#!/usr/bin/env python3
"""Run one command in a Landlock sandbox described by a JSON policy.

Usage:
  landlock-run.py --policy FILE   apply FILE's rules, then execve its command
  landlock-run.py --probe         print what this host supports as JSON

The policy is a JSON object:
  {
    "version": 1,
    "rules": [{"path": "/usr", "access": "exec"}, ...],
    "env": {"PATH": "...", ...},
    "cwd": "/abs/work",
    "command": ["/abs/bin", "arg", ...],
    "limits": {"fileSizeBytes": 8589934592},
    "maxAbi": 4
  }

Each rule grants one kind of access beneath an absolute path:
  read     list folders and read files
  exec     read, and run programs
  write    everything but creating device nodes: create, change, remove, rename, run
  device   read and write an existing device file (or every device in a folder such as /dev/pts)
A rule may set "optional": true to skip a path that does not exist, and "publicChildren": true to grant the access
to each world-readable entry directly inside the path instead of to the path itself, so files readable only through
the user's groups stay out. Anything no rule grants cannot be read, listed, written or run. The optional "maxAbi" uses
no Landlock feature newer than that ABI, to reproduce an older kernel's sandbox on a newer one. With "network": "none"
the seccomp filter refuses every new socket (only socket pairs still work), so the command reaches no network on any
Landlock ABI.

Before the command runs, the launcher drops every capability, sets no_new_privs, removes core dumps, caps file size, installs a seccomp
filter that refuses new Unix domain sockets (Landlock does not cover connecting to them, and they reach the user's
service manager, agents and terminals outside the sandbox), io_uring (which creates sockets without the socket
system call) and the kernel keyring, then restricts itself with Landlock and replaces itself with the command. Every
process the command starts inherits all of it. Any failure stops the launch with exit code 125 and a message that
starts with "seyali-sandbox:".

Only the Python standard library is used, so no build step is needed.
"""

import ctypes
import errno
import json
import os
import platform
import resource
import socket
import stat
import struct
import sys

EXIT_LAUNCH_FAILED = 125
EXIT_NOT_FOUND = 127
MIN_ABI = 3

SYS_LANDLOCK_CREATE_RULESET = 444
SYS_LANDLOCK_ADD_RULE = 445
SYS_LANDLOCK_RESTRICT_SELF = 446
LANDLOCK_CREATE_RULESET_VERSION = 1
LANDLOCK_RULE_PATH_BENEATH = 1

FS_EXECUTE = 1 << 0
FS_WRITE_FILE = 1 << 1
FS_READ_FILE = 1 << 2
FS_READ_DIR = 1 << 3
FS_REMOVE_DIR = 1 << 4
FS_REMOVE_FILE = 1 << 5
FS_MAKE_CHAR = 1 << 6
FS_MAKE_DIR = 1 << 7
FS_MAKE_REG = 1 << 8
FS_MAKE_SOCK = 1 << 9
FS_MAKE_FIFO = 1 << 10
FS_MAKE_BLOCK = 1 << 11
FS_MAKE_SYM = 1 << 12
FS_REFER = 1 << 13
FS_TRUNCATE = 1 << 14
FS_IOCTL_DEV = 1 << 15

FS_ABI1 = (1 << 13) - 1
FS_FILE_ONLY = FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV

PR_SET_NO_NEW_PRIVS = 38
PR_CAPBSET_DROP = 24
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_CLEAR_ALL = 4
CAP_SETPCAP = 8
LINUX_CAPABILITY_VERSION_3 = 0x20080522
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2

BPF_LD_W_ABS = 0x20
BPF_JEQ_K = 0x15
BPF_JGE_K = 0x35
BPF_RET_K = 0x06
SECCOMP_RET_ALLOW = 0x7FFF0000
SECCOMP_RET_ERRNO = 0x00050000
AF_UNIX = 1

ARCHES = {
    "x86_64": {"audit": 0xC000003E, "socket": 41, "denied": [248, 249, 250, 425, 426, 427], "x32": True},
    "aarch64": {"audit": 0xC00000B7, "socket": 198, "denied": [217, 218, 219, 425, 426, 427], "x32": False},
}

O_PATH = getattr(os, "O_PATH", 0o10000000)


class LaunchError(Exception):
    pass


libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
libc.prctl.restype = ctypes.c_int


class SockFprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


def syscall(number, *args):
    result = libc.syscall(ctypes.c_long(number), *args)
    if result < 0:
        return result, ctypes.get_errno()
    return result, 0


def landlock_abi():
    """The Landlock ABI version, or (None, reason) when Landlock cannot be used."""
    version, err = syscall(SYS_LANDLOCK_CREATE_RULESET, ctypes.c_void_p(None), ctypes.c_size_t(0), ctypes.c_uint32(LANDLOCK_CREATE_RULESET_VERSION))
    if version >= 0:
        return version, None
    if err == errno.ENOSYS:
        return None, "the kernel was built without Landlock"
    if err == errno.EOPNOTSUPP:
        return None, "Landlock is not enabled at boot (add landlock to the kernel's lsm= list)"
    return None, "Landlock answered %s" % os.strerror(err)


def handled_fs(abi):
    rights = FS_ABI1
    if abi >= 2:
        rights |= FS_REFER
    if abi >= 3:
        rights |= FS_TRUNCATE
    if abi >= 5:
        rights |= FS_IOCTL_DEV
    return rights


def access_rights(kind, handled):
    read = FS_READ_FILE | FS_READ_DIR
    if kind == "read":
        return read & handled
    if kind == "exec":
        return (read | FS_EXECUTE) & handled
    if kind == "write":
        return handled & ~(FS_MAKE_CHAR | FS_MAKE_BLOCK)
    if kind == "device":
        return (FS_READ_FILE | FS_WRITE_FILE | FS_TRUNCATE | FS_IOCTL_DEV | FS_READ_DIR) & handled
    raise LaunchError("unknown access %r" % kind)


def create_ruleset(handled):
    attr = struct.pack("=QQ", handled, 0)
    buffer = ctypes.create_string_buffer(attr, len(attr))
    fd, err = syscall(SYS_LANDLOCK_CREATE_RULESET, buffer, ctypes.c_size_t(8), ctypes.c_uint32(0))
    if fd < 0:
        raise LaunchError("cannot create a Landlock ruleset: %s" % os.strerror(err))
    return fd


def add_path_rule(ruleset, target, rights):
    try:
        fd = os.open(target, O_PATH | os.O_CLOEXEC)
    except OSError as error:
        raise LaunchError("cannot open %s for a rule: %s" % (target, error.strerror))
    try:
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            rights &= FS_FILE_ONLY
        if rights == 0:
            return
        attr = struct.pack("=Qi", rights, fd)
        buffer = ctypes.create_string_buffer(attr, len(attr))
        result, err = syscall(SYS_LANDLOCK_ADD_RULE, ctypes.c_int(ruleset), ctypes.c_int(LANDLOCK_RULE_PATH_BENEATH), buffer, ctypes.c_uint32(0))
        if result < 0:
            raise LaunchError("cannot add a rule for %s: %s" % (target, os.strerror(err)))
    finally:
        os.close(fd)


def public_children(parent):
    try:
        names = sorted(os.listdir(parent))
    except OSError as error:
        raise LaunchError("cannot list %s: %s" % (parent, error.strerror))
    children = []
    for name in names:
        child = os.path.join(parent, name)
        try:
            info = os.stat(child)
        except OSError:
            continue
        readable = info.st_mode & stat.S_IROTH
        searchable = not stat.S_ISDIR(info.st_mode) or info.st_mode & stat.S_IXOTH
        if readable and searchable:
            children.append(child)
    return children


def rule_targets(rule):
    target = rule["path"]
    if not os.path.exists(target):
        if rule.get("optional"):
            return []
        raise LaunchError("%s does not exist" % target)
    if rule["access"] == "write" and os.path.islink(target):
        raise LaunchError("%s is a symbolic link; a writable folder must be a real folder" % target)
    if rule.get("publicChildren"):
        return public_children(target)
    return [target]


def seccomp_filter(network=True):
    machine = platform.machine()
    arch = ARCHES.get(machine)
    if arch is None:
        raise LaunchError("no seccomp filter for the %s architecture" % machine)
    program = []

    def stmt(code, k):
        program.append((code, 0, 0, k))

    def jump(code, k, true_skip, false_skip):
        program.append((code, true_skip, false_skip, k))

    stmt(BPF_LD_W_ABS, 4)
    jump(BPF_JEQ_K, arch["audit"], 1, 0)
    stmt(BPF_RET_K, SECCOMP_RET_ERRNO | errno.EPERM)
    stmt(BPF_LD_W_ABS, 0)
    if arch["x32"]:
        jump(BPF_JGE_K, 0x40000000, 0, 1)
        stmt(BPF_RET_K, SECCOMP_RET_ERRNO | errno.EPERM)
    for number in arch["denied"]:
        jump(BPF_JEQ_K, number, 0, 1)
        stmt(BPF_RET_K, SECCOMP_RET_ERRNO | errno.ENOSYS)
    jump(BPF_JEQ_K, arch["socket"], 1, 0)
    stmt(BPF_RET_K, SECCOMP_RET_ALLOW)
    if not network:
        stmt(BPF_RET_K, SECCOMP_RET_ERRNO | errno.EACCES)
        return b"".join(struct.pack("=HBBI", code, jt, jf, k) for code, jt, jf, k in program), len(program)
    stmt(BPF_LD_W_ABS, 16)
    jump(BPF_JEQ_K, AF_UNIX, 0, 1)
    stmt(BPF_RET_K, SECCOMP_RET_ERRNO | errno.EACCES)
    stmt(BPF_RET_K, SECCOMP_RET_ALLOW)
    return b"".join(struct.pack("=HBBI", code, jt, jf, k) for code, jt, jf, k in program), len(program)


def install_seccomp(network=True):
    code, count = seccomp_filter(network)
    buffer = ctypes.create_string_buffer(code, len(code))
    program = SockFprog(count, ctypes.cast(buffer, ctypes.c_void_p))
    if libc.prctl(ctypes.c_int(PR_SET_SECCOMP), ctypes.c_ulong(SECCOMP_MODE_FILTER), ctypes.byref(program), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
        raise LaunchError("cannot install the seccomp filter: %s" % os.strerror(ctypes.get_errno()))


def effective_capabilities():
    try:
        with open("/proc/self/status", "r") as handle:
            for line in handle:
                if line.startswith("CapEff:"):
                    return int(line.split()[1], 16)
    except (OSError, ValueError):
        pass
    raise LaunchError("cannot read this process's capabilities")


def drop_capabilities():
    """Leave the command no capabilities, even when the console runs as root: Landlock does not stop a process with
    CAP_SYS_PTRACE from reading other processes through /proc."""
    if effective_capabilities() & (1 << CAP_SETPCAP):
        last = read_int("/proc/sys/kernel/cap_last_cap") or 63
        for capability in range(last + 1):
            if libc.prctl(ctypes.c_int(PR_CAPBSET_DROP), ctypes.c_ulong(capability), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
                raise LaunchError("cannot drop capability %d: %s" % (capability, os.strerror(ctypes.get_errno())))
    libc.prctl(ctypes.c_int(PR_CAP_AMBIENT), ctypes.c_ulong(PR_CAP_AMBIENT_CLEAR_ALL), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0))
    header = ctypes.create_string_buffer(struct.pack("=Ii", LINUX_CAPABILITY_VERSION_3, 0), 8)
    data = ctypes.create_string_buffer(bytes(24), 24)
    if libc.capset(header, data) != 0:
        raise LaunchError("cannot clear capabilities: %s" % os.strerror(ctypes.get_errno()))
    if effective_capabilities() != 0:
        raise LaunchError("capabilities are still held after dropping them")


def no_new_privs():
    if libc.prctl(ctypes.c_int(PR_SET_NO_NEW_PRIVS), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
        raise LaunchError("cannot set no_new_privs: %s" % os.strerror(ctypes.get_errno()))


def set_limits(limits):
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    size = limits.get("fileSizeBytes")
    if size is not None:
        if not isinstance(size, int) or size <= 0:
            raise LaunchError("limits.fileSizeBytes must be a positive integer")
        soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
        capped = size if hard == resource.RLIM_INFINITY else min(size, hard)
        resource.setrlimit(resource.RLIMIT_FSIZE, (capped, capped))


def restrict(rules, max_abi=None, network=True):
    abi, reason = landlock_abi()
    if abi is None:
        raise LaunchError(reason)
    if max_abi is not None:
        abi = min(abi, max_abi)
    if abi < MIN_ABI:
        raise LaunchError("Landlock ABI %d is too old; the sandbox needs ABI %d or later (Linux 6.2+)" % (abi, MIN_ABI))
    handled = handled_fs(abi)
    ruleset = create_ruleset(handled)
    try:
        for rule in rules:
            rights = access_rights(rule["access"], handled)
            for target in rule_targets(rule):
                add_path_rule(ruleset, target, rights)
        drop_capabilities()
        no_new_privs()
        install_seccomp(network)
        result, err = syscall(SYS_LANDLOCK_RESTRICT_SELF, ctypes.c_int(ruleset), ctypes.c_uint32(0))
        if result < 0:
            raise LaunchError("cannot restrict this process with Landlock: %s" % os.strerror(err))
    finally:
        os.close(ruleset)
    return abi


def read_policy(file):
    try:
        with open(file, "r", encoding="utf-8") as handle:
            policy = json.load(handle)
    except (OSError, ValueError) as error:
        raise LaunchError("cannot read the policy %s: %s" % (file, error))
    if not isinstance(policy, dict) or policy.get("version") != 1:
        raise LaunchError("the policy must be an object with version 1")
    rules = policy.get("rules")
    if not isinstance(rules, list):
        raise LaunchError("the policy needs a rules list")
    for rule in rules:
        if not isinstance(rule, dict) or not isinstance(rule.get("path"), str) or not os.path.isabs(rule["path"]):
            raise LaunchError("each rule needs an absolute path")
        if rule.get("access") not in ("read", "exec", "write", "device"):
            raise LaunchError("rule %s has an unknown access" % rule.get("path"))
    command = policy.get("command")
    if not isinstance(command, list) or not command or not all(isinstance(part, str) for part in command):
        raise LaunchError("the policy needs a command list")
    env = policy.get("env", {})
    if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) and "=" not in k for k, v in env.items()):
        raise LaunchError("env must map names to strings")
    cwd = policy.get("cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        raise LaunchError("the policy needs an absolute cwd")
    limits = policy.get("limits", {})
    if not isinstance(limits, dict):
        raise LaunchError("limits must be an object")
    max_abi = policy.get("maxAbi")
    if max_abi is not None and (not isinstance(max_abi, int) or isinstance(max_abi, bool) or max_abi < 1):
        raise LaunchError("maxAbi must be a positive integer")
    network = policy.get("network", "open")
    if network not in ("open", "none"):
        raise LaunchError("network must be open or none")
    return rules, command, env, cwd, limits, max_abi, network == "open"


def launch(file):
    rules, command, env, cwd, limits, max_abi, network = read_policy(file)
    set_limits(limits)
    restrict(rules, max_abi, network)
    try:
        os.chdir(cwd)
    except OSError as error:
        raise LaunchError("cannot enter %s: %s" % (cwd, error.strerror))
    os.closerange(3, 65536)
    try:
        os.execvpe(command[0], command, env)
    except OSError as error:
        sys.stderr.write("seyali-sandbox: cannot run %s: %s\n" % (command[0], error.strerror))
        sys.stderr.flush()
        os._exit(EXIT_NOT_FOUND if error.errno == errno.ENOENT else EXIT_LAUNCH_FAILED)


def read_int(file):
    try:
        with open(file, "r") as handle:
            return int(handle.read().strip())
    except (OSError, ValueError):
        return None


def probe():
    abi, reason = landlock_abi()
    report = {
        "landlock": abi is not None and abi >= MIN_ABI,
        "abi": abi,
        "seccomp": False,
        "reason": reason,
        "ptraceScope": read_int("/proc/sys/kernel/yama/ptrace_scope"),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "python": platform.python_version(),
    }
    if abi is not None and abi < MIN_ABI:
        report["reason"] = "Landlock ABI %d is too old; the sandbox needs ABI %d or later (Linux 6.2+)" % (abi, MIN_ABI)
    if report["landlock"]:
        read_end, write_end = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(read_end)
            message = "ok"
            try:
                restrict([{"path": "/proc", "access": "read"}])
                try:
                    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()
                    message = "the seccomp filter did not refuse a Unix socket"
                except OSError:
                    pass
                try:
                    os.listdir("/")
                    message = "Landlock did not refuse a folder outside the rules"
                except OSError:
                    pass
            except LaunchError as error:
                message = str(error)
            except Exception as error:
                message = "the trial sandbox failed: %s" % error
            os.write(write_end, message.encode("utf-8"))
            os._exit(0)
        os.close(write_end)
        chunks = []
        while True:
            chunk = os.read(read_end, 4096)
            if not chunk:
                break
            chunks.append(chunk)
        os.close(read_end)
        os.waitpid(child, 0)
        message = b"".join(chunks).decode("utf-8", "replace") or "the trial sandbox exited without an answer"
        if message == "ok":
            report["seccomp"] = True
        else:
            report["landlock"] = False
            report["reason"] = message
    report["ok"] = bool(report["landlock"] and report["seccomp"])
    sys.stdout.write(json.dumps(report) + "\n")
    return 0


def main(argv):
    if argv == ["--probe"]:
        return probe()
    if len(argv) == 2 and argv[0] == "--policy":
        try:
            launch(argv[1])
        except LaunchError as error:
            sys.stderr.write("seyali-sandbox: %s\n" % error)
            return EXIT_LAUNCH_FAILED
    sys.stderr.write("usage: landlock-run.py --policy FILE | --probe\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
