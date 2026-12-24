/*
 * seyali-sandbox: run one command in a Landlock and seccomp sandbox, watched by a supervisor.
 *
 *   seyali-sandbox run --policy FILE    run FILE's command sandboxed; exits with the command's status
 *   seyali-sandbox probe [--cgroup-parent DIR]   print what this host supports as JSON
 *   seyali-sandbox version
 *
 * Only libc and kernel headers are used. Build:
 *   gcc -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 -fPIE -pie -o seyali-sandbox seyali-sandbox.c -lpthread
 *
 * The process forks. The child joins the sandbox's cgroup, starts a new session, drops capabilities, sets
 * no_new_privs, installs a seccomp filter whose listener it hands to the parent over a socket pair, restricts
 * itself with Landlock and runs the command. The parent stays outside the sandbox as the supervisor: it answers
 * the filter's notifications for syscalls that act on another process, enforces the limits the kernel cannot
 * (disk use, and tasks or memory when those cgroup controllers are missing), and kills the sandbox's whole cgroup
 * when the command ends. If the supervisor dies the child gets SIGKILL (PR_SET_PDEATHSIG); the console kills the
 * rest of the cgroup.
 *
 * Any launch failure exits 125 with a message that starts with "seyali-sandbox:".
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/magic.h>
#include <linux/seccomp.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/utsname.h>
#include <sys/wait.h>

#define VERSION "1.1.0"
#define EXIT_LAUNCH_FAILED 125
#define EXIT_NOT_FOUND 127
#define EXIT_LIMIT 137
#define MIN_ABI 3
#define MAX_DEPTH 256
#define MEMORY_POLL_MS 100

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "seyali-sandbox reads seccomp arguments as little-endian"
#endif

#if defined(__x86_64__)
#define AUDIT_ARCH_NATIVE AUDIT_ARCH_X86_64
#define ARCH_NAME "x86_64"
#elif defined(__aarch64__)
#define AUDIT_ARCH_NATIVE AUDIT_ARCH_AARCH64
#define ARCH_NAME "aarch64"
#else
#error "seyali-sandbox supports x86_64 and aarch64"
#endif

#ifndef CGROUP2_SUPER_MAGIC
#define CGROUP2_SUPER_MAGIC 0x63677270
#endif
#ifndef LANDLOCK_RULE_NET_PORT
#define LANDLOCK_RULE_NET_PORT 2
#endif
#ifndef SECCOMP_IOCTL_NOTIF_SET_FLAGS
#define SECCOMP_IOCTL_NOTIF_SET_FLAGS SECCOMP_IOW(4, __u64)
#endif
#ifndef SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP
#define SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP (1UL << 0)
#endif

#define FS_EXECUTE (1ULL << 0)
#define FS_WRITE_FILE (1ULL << 1)
#define FS_READ_FILE (1ULL << 2)
#define FS_READ_DIR (1ULL << 3)
#define FS_MAKE_CHAR (1ULL << 6)
#define FS_MAKE_BLOCK (1ULL << 11)
#define FS_REFER (1ULL << 13)
#define FS_TRUNCATE (1ULL << 14)
#define FS_IOCTL_DEV (1ULL << 15)
#define FS_ABI1 ((1ULL << 13) - 1)
#define FS_FILE_ONLY (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV)
#define NET_BIND_TCP (1ULL << 0)
#define NET_CONNECT_TCP (1ULL << 1)
#define SCOPE_ABSTRACT_UNIX (1ULL << 0)
#define SCOPE_SIGNAL (1ULL << 1)

enum { ACCESS_READ, ACCESS_EXEC, ACCESS_WRITE, ACCESS_DEVICE };

/* ---------- small helpers ---------- */

static void message(const char *fmt, va_list ap) {
  char buf[4096];
  vsnprintf(buf, sizeof buf, fmt, ap);
  dprintf(2, "seyali-sandbox: %s\n", buf);
}

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  message(fmt, ap);
  va_end(ap);
}

static void fail(const char *fmt, ...) __attribute__((noreturn, format(printf, 1, 2)));
static void fail(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  message(fmt, ap);
  va_end(ap);
  _exit(EXIT_LAUNCH_FAILED);
}

static void *xmalloc(size_t size) {
  void *p = malloc(size ? size : 1);
  if (!p) fail("out of memory");
  return p;
}

static void *xrealloc(void *p, size_t size) {
  void *q = realloc(p, size ? size : 1);
  if (!q) fail("out of memory");
  return q;
}

static char *xstrdup(const char *s) {
  char *p = strdup(s);
  if (!p) fail("out of memory");
  return p;
}

static char *xprintf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static char *xprintf(const char *fmt, ...) {
  va_list ap;
  char *out = NULL;
  va_start(ap, fmt);
  int n = vasprintf(&out, fmt, ap);
  va_end(ap);
  if (n < 0) fail("out of memory");
  return out;
}

static ssize_t read_small(const char *path, char *buf, size_t size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  size_t used = 0;
  while (used + 1 < size) {
    ssize_t n = read(fd, buf + used, size - 1 - used);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) {
      int saved = errno;
      close(fd);
      errno = saved;
      return -1;
    }
    if (n == 0) break;
    used += (size_t)n;
  }
  close(fd);
  buf[used] = 0;
  return (ssize_t)used;
}

static char *read_all(const char *path, size_t limit) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  size_t cap = 4096, used = 0;
  char *buf = xmalloc(cap);
  for (;;) {
    if (used + 1 >= cap) {
      if (cap >= limit) {
        free(buf);
        close(fd);
        errno = EFBIG;
        return NULL;
      }
      cap *= 2;
      buf = xrealloc(buf, cap);
    }
    ssize_t n = read(fd, buf + used, cap - 1 - used);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) {
      int saved = errno;
      free(buf);
      close(fd);
      errno = saved;
      return NULL;
    }
    if (n == 0) break;
    used += (size_t)n;
  }
  close(fd);
  buf[used] = 0;
  return buf;
}

static int write_text(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0) return -errno;
  size_t len = strlen(text);
  ssize_t n = write(fd, text, len);
  int err = n < 0 ? -errno : 0;
  close(fd);
  return err;
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sleep_ms(long ms) {
  struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {
  }
}

static int sys_pidfd_open(pid_t pid, unsigned flags) { return (int)syscall(SYS_pidfd_open, pid, flags); }
static int sys_pidfd_send_signal(int fd, int sig, unsigned flags) { return (int)syscall(SYS_pidfd_send_signal, fd, sig, NULL, flags); }

/* ---------- a minimal JSON parser ---------- */

enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ };

typedef struct jv {
  int type;
  bool boolean;
  bool integer;
  long long num;
  char *str;
  size_t count;
  struct jv *items;
  char **keys;
} jv;

typedef struct {
  const char *p, *end;
  int depth;
  const char *err;
} jparser;

static void jws(jparser *s) {
  while (s->p < s->end && (*s->p == ' ' || *s->p == '\t' || *s->p == '\n' || *s->p == '\r')) s->p++;
}

static int jhex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static bool jhex4(jparser *s, uint32_t *out) {
  if (s->end - s->p < 4) return false;
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) {
    int h = jhex(s->p[i]);
    if (h < 0) return false;
    v = v * 16 + (uint32_t)h;
  }
  s->p += 4;
  *out = v;
  return true;
}

static bool jstring(jparser *s, char **out) {
  s->p++;
  size_t cap = 32, len = 0;
  char *buf = xmalloc(cap);
  for (;;) {
    if (len + 5 >= cap) buf = xrealloc(buf, cap *= 2);
    if (s->p >= s->end) {
      s->err = "a string is not closed";
      free(buf);
      return false;
    }
    unsigned char c = (unsigned char)*s->p++;
    if (c == '"') break;
    if (c < 0x20) {
      s->err = "a string holds a control character";
      free(buf);
      return false;
    }
    if (c != '\\') {
      buf[len++] = (char)c;
      continue;
    }
    if (s->p >= s->end) {
      s->err = "a string ends in an escape";
      free(buf);
      return false;
    }
    char e = *s->p++;
    uint32_t cp;
    switch (e) {
      case '"': buf[len++] = '"'; continue;
      case '\\': buf[len++] = '\\'; continue;
      case '/': buf[len++] = '/'; continue;
      case 'b': buf[len++] = '\b'; continue;
      case 'f': buf[len++] = '\f'; continue;
      case 'n': buf[len++] = '\n'; continue;
      case 'r': buf[len++] = '\r'; continue;
      case 't': buf[len++] = '\t'; continue;
      case 'u': break;
      default:
        s->err = "a string has an unknown escape";
        free(buf);
        return false;
    }
    if (!jhex4(s, &cp)) {
      s->err = "a string has a bad \\u escape";
      free(buf);
      return false;
    }
    if (cp >= 0xD800 && cp <= 0xDBFF) {
      uint32_t low;
      if (s->end - s->p < 2 || s->p[0] != '\\' || s->p[1] != 'u') {
        s->err = "a string has an unpaired surrogate";
        free(buf);
        return false;
      }
      s->p += 2;
      if (!jhex4(s, &low) || low < 0xDC00 || low > 0xDFFF) {
        s->err = "a string has an unpaired surrogate";
        free(buf);
        return false;
      }
      cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
    } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
      s->err = "a string has an unpaired surrogate";
      free(buf);
      return false;
    }
    if (cp == 0) {
      s->err = "a string holds a NUL character";
      free(buf);
      return false;
    }
    if (cp < 0x80) {
      buf[len++] = (char)cp;
    } else if (cp < 0x800) {
      buf[len++] = (char)(0xC0 | (cp >> 6));
      buf[len++] = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      buf[len++] = (char)(0xE0 | (cp >> 12));
      buf[len++] = (char)(0x80 | ((cp >> 6) & 0x3F));
      buf[len++] = (char)(0x80 | (cp & 0x3F));
    } else {
      buf[len++] = (char)(0xF0 | (cp >> 18));
      buf[len++] = (char)(0x80 | ((cp >> 12) & 0x3F));
      buf[len++] = (char)(0x80 | ((cp >> 6) & 0x3F));
      buf[len++] = (char)(0x80 | (cp & 0x3F));
    }
  }
  buf[len] = 0;
  *out = buf;
  return true;
}

static bool jnumber(jparser *s, jv *out) {
  const char *start = s->p;
  bool integer = true;
  if (s->p < s->end && *s->p == '-') s->p++;
  if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
    s->err = "a number is malformed";
    return false;
  }
  if (*s->p == '0') s->p++;
  else
    while (s->p < s->end && *s->p >= '0' && *s->p <= '9') s->p++;
  if (s->p < s->end && *s->p == '.') {
    integer = false;
    s->p++;
    if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
      s->err = "a number is malformed";
      return false;
    }
    while (s->p < s->end && *s->p >= '0' && *s->p <= '9') s->p++;
  }
  if (s->p < s->end && (*s->p == 'e' || *s->p == 'E')) {
    integer = false;
    s->p++;
    if (s->p < s->end && (*s->p == '+' || *s->p == '-')) s->p++;
    if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
      s->err = "a number is malformed";
      return false;
    }
    while (s->p < s->end && *s->p >= '0' && *s->p <= '9') s->p++;
  }
  out->type = J_NUM;
  out->integer = false;
  if (integer) {
    char tmp[32];
    size_t len = (size_t)(s->p - start);
    if (len < sizeof tmp) {
      memcpy(tmp, start, len);
      tmp[len] = 0;
      errno = 0;
      long long v = strtoll(tmp, NULL, 10);
      if (errno == 0) {
        out->integer = true;
        out->num = v;
      }
    }
  }
  return true;
}

static bool jvalue(jparser *s, jv *out);

static bool jarray(jparser *s, jv *out) {
  s->p++;
  out->type = J_ARR;
  size_t cap = 0;
  jws(s);
  if (s->p < s->end && *s->p == ']') {
    s->p++;
    return true;
  }
  for (;;) {
    if (out->count == cap) out->items = xrealloc(out->items, (cap = cap ? cap * 2 : 8) * sizeof(jv));
    memset(&out->items[out->count], 0, sizeof(jv));
    if (!jvalue(s, &out->items[out->count])) return false;
    out->count++;
    jws(s);
    if (s->p < s->end && *s->p == ',') {
      s->p++;
      continue;
    }
    if (s->p < s->end && *s->p == ']') {
      s->p++;
      return true;
    }
    s->err = "an array is malformed";
    return false;
  }
}

static bool jobject(jparser *s, jv *out) {
  s->p++;
  out->type = J_OBJ;
  size_t cap = 0;
  jws(s);
  if (s->p < s->end && *s->p == '}') {
    s->p++;
    return true;
  }
  for (;;) {
    jws(s);
    if (s->p >= s->end || *s->p != '"') {
      s->err = "an object key is not a string";
      return false;
    }
    if (out->count == cap) {
      cap = cap ? cap * 2 : 8;
      out->items = xrealloc(out->items, cap * sizeof(jv));
      out->keys = xrealloc(out->keys, cap * sizeof(char *));
    }
    if (!jstring(s, &out->keys[out->count])) return false;
    jws(s);
    if (s->p >= s->end || *s->p != ':') {
      free(out->keys[out->count]);
      s->err = "an object is malformed";
      return false;
    }
    s->p++;
    memset(&out->items[out->count], 0, sizeof(jv));
    if (!jvalue(s, &out->items[out->count])) {
      free(out->keys[out->count]);
      return false;
    }
    out->count++;
    jws(s);
    if (s->p < s->end && *s->p == ',') {
      s->p++;
      continue;
    }
    if (s->p < s->end && *s->p == '}') {
      s->p++;
      return true;
    }
    s->err = "an object is malformed";
    return false;
  }
}

static bool jliteral(jparser *s, const char *word) {
  size_t len = strlen(word);
  if ((size_t)(s->end - s->p) < len || memcmp(s->p, word, len) != 0) {
    s->err = "an unknown literal";
    return false;
  }
  s->p += len;
  return true;
}

static bool jvalue(jparser *s, jv *out) {
  if (++s->depth > 64) {
    s->err = "the JSON nests too deeply";
    return false;
  }
  jws(s);
  bool ok;
  if (s->p >= s->end) {
    s->err = "the JSON ends early";
    ok = false;
  } else if (*s->p == '{') {
    ok = jobject(s, out);
  } else if (*s->p == '[') {
    ok = jarray(s, out);
  } else if (*s->p == '"') {
    out->type = J_STR;
    ok = jstring(s, &out->str);
  } else if (*s->p == 't') {
    out->type = J_BOOL;
    out->boolean = true;
    ok = jliteral(s, "true");
  } else if (*s->p == 'f') {
    out->type = J_BOOL;
    ok = jliteral(s, "false");
  } else if (*s->p == 'n') {
    out->type = J_NULL;
    ok = jliteral(s, "null");
  } else {
    ok = jnumber(s, out);
  }
  s->depth--;
  return ok;
}

static const jv *jget(const jv *obj, const char *key) {
  const jv *found = NULL;
  if (!obj || obj->type != J_OBJ) return NULL;
  for (size_t i = 0; i < obj->count; i++)
    if (strcmp(obj->keys[i], key) == 0) found = &obj->items[i];
  return found && found->type != J_NULL ? found : NULL;
}

/* ---------- the policy ---------- */

typedef struct {
  char *path;
  int access;
  bool optional;
  bool public_children;
} rule_t;

typedef struct {
  rule_t *rules;
  size_t nrules;
  char **argv;
  char **env;
  const char *path_env;
  char *cwd;
  long long file_size;
  long long memory;
  long long tasks;
  long long cpu_percent;
  long long io_weight;
  long long disk_bytes;
  long long disk_files;
  long long disk_check_ms;
  long long max_abi;
  bool network;
  char *cgroup;
  bool cgroup_create;
  char **watch;
  size_t nwatch;
  int port_from, port_to, reserved_from, reserved_to;
  uint8_t *protected_ports;
} policy_t;

static bool is_abs(const char *p) { return p && p[0] == '/'; }

static long long positive(const jv *obj, const char *key, const char *label) {
  const jv *v = jget(obj, key);
  if (!v) return 0;
  if (v->type != J_NUM || !v->integer || v->num <= 0) fail("%s must be a positive integer", label);
  return v->num;
}

static int port_of(const jv *obj, const char *key) {
  const jv *v = jget(obj, key);
  if (!v || v->type != J_NUM || !v->integer || v->num < 1 || v->num > 65535) fail("ports.%s must be a port number", key);
  return (int)v->num;
}

static bool port_set(const uint8_t *bits, int port) { return bits && (bits[port >> 3] >> (port & 7)) & 1; }

static void read_policy(const char *file, policy_t *p) {
  memset(p, 0, sizeof *p);
  char *text = read_all(file, 16 << 20);
  if (!text) fail("cannot read the policy %s: %s", file, strerror(errno));
  jparser s = {text, text + strlen(text), 0, NULL};
  jv root;
  memset(&root, 0, sizeof root);
  if (!jvalue(&s, &root)) fail("cannot read the policy %s: %s", file, s.err ? s.err : "invalid JSON");
  jws(&s);
  if (s.p != s.end) fail("cannot read the policy %s: extra data after the JSON", file);
  const jv *version = jget(&root, "version");
  if (root.type != J_OBJ || !version || version->type != J_NUM || !version->integer || version->num != 1) fail("the policy must be an object with version 1");

  const jv *rules = jget(&root, "rules");
  if (!rules || rules->type != J_ARR) fail("the policy needs a rules list");
  p->rules = xmalloc(rules->count * sizeof(rule_t));
  for (size_t i = 0; i < rules->count; i++) {
    const jv *r = &rules->items[i];
    const jv *path = jget(r, "path");
    if (r->type != J_OBJ || !path || path->type != J_STR || !is_abs(path->str)) fail("each rule needs an absolute path");
    const jv *access = jget(r, "access");
    const char *a = access && access->type == J_STR ? access->str : "";
    int kind = strcmp(a, "read") == 0 ? ACCESS_READ : strcmp(a, "exec") == 0 ? ACCESS_EXEC : strcmp(a, "write") == 0 ? ACCESS_WRITE : strcmp(a, "device") == 0 ? ACCESS_DEVICE : -1;
    if (kind < 0) fail("rule %s has an unknown access", path->str);
    const jv *optional = jget(r, "optional");
    const jv *children = jget(r, "publicChildren");
    p->rules[i] = (rule_t){path->str, kind, optional && optional->type == J_BOOL && optional->boolean, children && children->type == J_BOOL && children->boolean};
  }
  p->nrules = rules->count;

  const jv *command = jget(&root, "command");
  if (!command || command->type != J_ARR || command->count == 0) fail("the policy needs a command list");
  p->argv = xmalloc((command->count + 1) * sizeof(char *));
  for (size_t i = 0; i < command->count; i++) {
    if (command->items[i].type != J_STR) fail("the policy needs a command list");
    p->argv[i] = command->items[i].str;
  }
  p->argv[command->count] = NULL;

  const jv *env = jget(&root, "env");
  size_t nenv = env ? env->count : 0;
  if (env && env->type != J_OBJ) fail("env must map names to strings");
  p->env = xmalloc((nenv + 1) * sizeof(char *));
  p->path_env = "/usr/local/bin:/usr/bin:/bin";
  for (size_t i = 0; i < nenv; i++) {
    if (env->items[i].type != J_STR || strchr(env->keys[i], '=') || !env->keys[i][0]) fail("env must map names to strings");
    p->env[i] = xprintf("%s=%s", env->keys[i], env->items[i].str);
    if (strcmp(env->keys[i], "PATH") == 0) p->path_env = env->items[i].str;
  }
  p->env[nenv] = NULL;

  const jv *cwd = jget(&root, "cwd");
  if (!cwd || cwd->type != J_STR || !is_abs(cwd->str)) fail("the policy needs an absolute cwd");
  p->cwd = cwd->str;

  const jv *limits = jget(&root, "limits");
  if (limits && limits->type != J_OBJ) fail("limits must be an object");
  p->file_size = positive(limits, "fileSizeBytes", "limits.fileSizeBytes");
  p->memory = positive(limits, "memoryBytes", "limits.memoryBytes");
  p->tasks = positive(limits, "tasks", "limits.tasks");
  p->cpu_percent = positive(limits, "cpuPercent", "limits.cpuPercent");
  p->io_weight = positive(limits, "ioWeight", "limits.ioWeight");
  p->disk_bytes = positive(limits, "diskBytes", "limits.diskBytes");
  p->disk_files = positive(limits, "diskFiles", "limits.diskFiles");
  p->disk_check_ms = positive(limits, "diskCheckMs", "limits.diskCheckMs");
  if (!p->disk_check_ms) p->disk_check_ms = 5000;
  if (p->io_weight > 10000) fail("limits.ioWeight must be at most 10000");

  p->max_abi = positive(&root, "maxAbi", "maxAbi");
  const jv *maxabi = jget(&root, "maxAbi");
  if (maxabi && maxabi->type != J_NUM) fail("maxAbi must be a positive integer");

  const jv *network = jget(&root, "network");
  const char *net = network && network->type == J_STR ? network->str : network ? "" : "open";
  if (strcmp(net, "open") != 0 && strcmp(net, "none") != 0) fail("network must be open or none");
  p->network = strcmp(net, "open") == 0;

  const jv *cgroup = jget(&root, "cgroup");
  if (cgroup) {
    const jv *path = jget(cgroup, "path");
    const jv *create = jget(cgroup, "create");
    if (cgroup->type != J_OBJ || !path || path->type != J_STR || !is_abs(path->str) || strstr(path->str, "/..") || strstr(path->str, "/./"))
      fail("cgroup.path must be an absolute folder in the cgroup file system");
    p->cgroup = path->str;
    p->cgroup_create = create && create->type == J_BOOL && create->boolean;
  }

  const jv *watch = jget(&root, "watch");
  if (watch) {
    if (watch->type != J_ARR) fail("watch must be a list of absolute folders");
    p->watch = xmalloc(watch->count * sizeof(char *));
    for (size_t i = 0; i < watch->count; i++) {
      if (watch->items[i].type != J_STR || !is_abs(watch->items[i].str)) fail("watch must be a list of absolute folders");
      p->watch[i] = watch->items[i].str;
    }
    p->nwatch = watch->count;
  }

  const jv *ports = jget(&root, "ports");
  if (ports) {
    if (ports->type != J_OBJ) fail("ports must be an object");
    p->port_from = port_of(ports, "from");
    p->port_to = port_of(ports, "to");
    if (p->port_from > p->port_to) fail("ports.from must not be above ports.to");
    const jv *reserved = jget(ports, "reserved");
    if (reserved) {
      p->reserved_from = port_of(reserved, "from");
      p->reserved_to = port_of(reserved, "to");
      if (p->reserved_from > p->reserved_to) fail("ports.reserved.from must not be above ports.reserved.to");
    }
    const jv *protect = jget(ports, "protected");
    if (protect) {
      if (protect->type != J_ARR) fail("ports.protected must be a list of port ranges");
      if (protect->count) p->protected_ports = calloc(65536 / 8, 1);
      if (protect->count && !p->protected_ports) fail("out of memory");
      for (size_t i = 0; i < protect->count; i++) {
        const jv *range = &protect->items[i];
        if (range->type != J_OBJ) fail("ports.protected must be a list of port ranges");
        int from = port_of(range, "from"), to = port_of(range, "to");
        if (from > to) fail("a protected port range must not start above its end");
        for (int port = from; port <= to; port++) p->protected_ports[port >> 3] |= (uint8_t)(1u << (port & 7));
      }
    }
  }
}

/* ---------- Landlock ---------- */

struct ruleset_attr {
  uint64_t fs;
  uint64_t net;
  uint64_t scoped;
};

struct path_attr {
  uint64_t allowed;
  int32_t parent_fd;
} __attribute__((packed));

struct port_attr {
  uint64_t allowed;
  uint64_t port;
};

static int landlock_abi(const char **reason) {
  long v = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (v >= 0) return (int)v;
  if (errno == ENOSYS) *reason = "the kernel was built without Landlock";
  else if (errno == EOPNOTSUPP) *reason = "Landlock is not enabled at boot (add landlock to the kernel's lsm= list)";
  else *reason = xprintf("Landlock answered %s", strerror(errno));
  return -1;
}

static int usable_abi(long long max_abi) {
  const char *reason = NULL;
  int abi = landlock_abi(&reason);
  if (abi < 0) fail("%s", reason);
  if (max_abi && max_abi < abi) abi = (int)max_abi;
  if (abi < MIN_ABI) fail("Landlock ABI %d is too old; the sandbox needs ABI %d or later (Linux 6.2+)", abi, MIN_ABI);
  return abi;
}

static uint64_t handled_fs(int abi) {
  uint64_t rights = FS_ABI1;
  if (abi >= 2) rights |= FS_REFER;
  if (abi >= 3) rights |= FS_TRUNCATE;
  if (abi >= 5) rights |= FS_IOCTL_DEV;
  return rights;
}

static uint64_t access_rights(int kind, uint64_t handled) {
  uint64_t read = FS_READ_FILE | FS_READ_DIR;
  switch (kind) {
    case ACCESS_READ: return read & handled;
    case ACCESS_EXEC: return (read | FS_EXECUTE) & handled;
    case ACCESS_WRITE: return handled & ~(FS_MAKE_CHAR | FS_MAKE_BLOCK);
    default: return (FS_READ_FILE | FS_WRITE_FILE | FS_TRUNCATE | FS_IOCTL_DEV | FS_READ_DIR) & handled;
  }
}

static void add_path_rule(int ruleset, const char *target, uint64_t rights) {
  int fd = open(target, O_PATH | O_CLOEXEC);
  if (fd < 0) fail("cannot open %s for a rule: %s", target, strerror(errno));
  struct stat st;
  if (fstat(fd, &st) < 0) fail("cannot open %s for a rule: %s", target, strerror(errno));
  if (!S_ISDIR(st.st_mode)) rights &= FS_FILE_ONLY;
  if (rights) {
    struct path_attr attr = {rights, fd};
    if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &attr, 0) < 0) fail("cannot add a rule for %s: %s", target, strerror(errno));
  }
  close(fd);
}

static void add_port_rule(int ruleset, uint64_t port, uint64_t rights) {
  struct port_attr attr = {rights, port};
  if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_NET_PORT, &attr, 0) < 0) fail("cannot add a rule for port %llu: %s", (unsigned long long)port, strerror(errno));
}

static void add_rule_targets(int ruleset, const rule_t *rule, uint64_t rights) {
  struct stat st;
  if (stat(rule->path, &st) < 0) {
    if (rule->optional) return;
    fail("%s does not exist", rule->path);
  }
  struct stat lst;
  if (rule->access == ACCESS_WRITE && lstat(rule->path, &lst) == 0 && S_ISLNK(lst.st_mode)) fail("%s is a symbolic link; a writable folder must be a real folder", rule->path);
  if (!rule->public_children) {
    add_path_rule(ruleset, rule->path, rights);
    return;
  }
  DIR *dir = opendir(rule->path);
  if (!dir) fail("cannot list %s: %s", rule->path, strerror(errno));
  struct dirent *entry;
  while ((entry = readdir(dir))) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    char *child = xprintf("%s/%s", strcmp(rule->path, "/") == 0 ? "" : rule->path, entry->d_name);
    struct stat cst;
    if (stat(child, &cst) == 0) {
      bool readable = cst.st_mode & S_IROTH;
      bool searchable = !S_ISDIR(cst.st_mode) || (cst.st_mode & S_IXOTH);
      if (readable && searchable) add_path_rule(ruleset, child, rights);
    }
    free(child);
  }
  closedir(dir);
}

static bool in_range(int port, int from, int to) { return from && port >= from && port <= to; }

/* Builds the ruleset; returns its fd. Bind is limited to the session's ports and ephemeral ports (port 0).
 * Once TCP connect is handled, Landlock refuses every port without an allow rule, on every address, so connect
 * gets a rule for each port except other sessions' ports and the protected ports. */
static int build_ruleset(const policy_t *p, int abi) {
  struct ruleset_attr attr = {handled_fs(abi), 0, 0};
  size_t size = sizeof(uint64_t);
  bool ports = abi >= 4 && p->network && p->port_from;
  bool connect = ports && (p->reserved_from || p->protected_ports);
  if (ports) {
    attr.net = NET_BIND_TCP | (connect ? NET_CONNECT_TCP : 0);
    size = 2 * sizeof(uint64_t);
  }
  if (abi >= 6) {
    attr.scoped = SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL;
    size = sizeof attr;
  }
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, size, 0);
  if (ruleset < 0) fail("cannot create a Landlock ruleset: %s", strerror(errno));
  for (size_t i = 0; i < p->nrules; i++) add_rule_targets(ruleset, &p->rules[i], access_rights(p->rules[i].access, attr.fs));
  if (ports) {
    add_port_rule(ruleset, 0, NET_BIND_TCP);
    for (int port = 1; port <= 65535; port++) {
      bool own = in_range(port, p->port_from, p->port_to);
      uint64_t rights = own ? NET_BIND_TCP : 0;
      if (connect && !port_set(p->protected_ports, port) && (own || !in_range(port, p->reserved_from, p->reserved_to))) rights |= NET_CONNECT_TCP;
      if (rights) add_port_rule(ruleset, (uint64_t)port, rights);
    }
  }
  return ruleset;
}

/* ---------- seccomp ---------- */

typedef struct {
  struct sock_filter *v;
  size_t n, cap;
} prog_t;

static void emit(prog_t *p, uint16_t code, uint8_t jt, uint8_t jf, uint32_t k) {
  if (p->n == p->cap) p->v = xrealloc(p->v, (p->cap = p->cap ? p->cap * 2 : 64) * sizeof(struct sock_filter));
  p->v[p->n++] = (struct sock_filter){code, jt, jf, k};
}

#define OP_LD (BPF_LD | BPF_W | BPF_ABS)
#define OP_JEQ (BPF_JMP | BPF_JEQ | BPF_K)
#define OP_JGE (BPF_JMP | BPF_JGE | BPF_K)
#define OP_JSET (BPF_JMP | BPF_JSET | BPF_K)
#define OP_RET (BPF_RET | BPF_K)
#define ARG(i) ((uint32_t)(offsetof(struct seccomp_data, args) + 8 * (i)))
#define RET_ALLOW SECCOMP_RET_ALLOW
#define RET_NOTIFY SECCOMP_RET_USER_NOTIF
#define RET_ERRNO(e) (SECCOMP_RET_ERRNO | ((e) & SECCOMP_RET_DATA))

static void ret(prog_t *p, uint32_t value) { emit(p, OP_RET, 0, 0, value); }
static void ld(prog_t *p, uint32_t offset) { emit(p, OP_LD, 0, 0, offset); }

/* One syscall: if nr matches, run block (which always returns), else fall through. */
static void when(prog_t *p, long nr, const prog_t *block) {
  if (block->n > 255) fail("a seccomp block is too long");
  ld(p, offsetof(struct seccomp_data, nr));
  emit(p, OP_JEQ, 0, (uint8_t)block->n, (uint32_t)nr);
  for (size_t i = 0; i < block->n; i++) emit(p, block->v[i].code, block->v[i].jt, block->v[i].jf, block->v[i].k);
}

static void when_ret(prog_t *p, long nr, uint32_t value) {
  prog_t b = {0};
  ret(&b, value);
  when(p, nr, &b);
  free(b.v);
}

/* Allows the call when the pid argument is 0 (the caller itself), asks the supervisor otherwise. */
static void when_pid(prog_t *p, long nr, int arg) {
  prog_t b = {0};
  ld(&b, ARG(arg));
  emit(&b, OP_JEQ, 0, 1, 0);
  ret(&b, RET_ALLOW);
  ret(&b, RET_NOTIFY);
  when(p, nr, &b);
  free(b.v);
}

/* get/setpriority and ioprio_set: who == 0 means the caller or its group, unless which names a user. */
static void when_who(prog_t *p, long nr, uint32_t which_user) {
  prog_t b = {0};
  ld(&b, ARG(1));
  emit(&b, OP_JEQ, 0, 3, 0);
  ld(&b, ARG(0));
  emit(&b, OP_JEQ, 1, 0, which_user);
  ret(&b, RET_ALLOW);
  ret(&b, RET_NOTIFY);
  when(p, nr, &b);
  free(b.v);
}

typedef struct {
  bool network;
  bool count_tasks;
} filter_opts;

static prog_t build_filter(filter_opts o) {
  prog_t p = {0};
  prog_t b = {0};
  ld(&p, offsetof(struct seccomp_data, arch));
  emit(&p, OP_JEQ, 1, 0, AUDIT_ARCH_NATIVE);
  ret(&p, RET_ERRNO(EPERM));
  ld(&p, offsetof(struct seccomp_data, nr));
#if defined(__x86_64__)
  emit(&p, OP_JGE, 0, 1, 0x40000000);
  ret(&p, RET_ERRNO(EPERM));
#endif

  static const long unavailable[] = {
      SYS_io_uring_setup, SYS_io_uring_enter, SYS_io_uring_register, SYS_add_key, SYS_request_key, SYS_keyctl,
      SYS_shmget, SYS_shmat, SYS_shmdt, SYS_shmctl, SYS_msgget, SYS_msgsnd, SYS_msgrcv, SYS_msgctl,
      SYS_semget, SYS_semop, SYS_semtimedop, SYS_semctl, SYS_mq_open, SYS_mq_unlink, SYS_mq_timedsend,
      SYS_mq_timedreceive, SYS_mq_notify, SYS_mq_getsetattr,
  };
  for (size_t i = 0; i < sizeof unavailable / sizeof *unavailable; i++) when_ret(&p, unavailable[i], RET_ERRNO(ENOSYS));

  static const long refused[] = {
      SYS_ptrace, SYS_process_vm_readv, SYS_process_vm_writev, SYS_perf_event_open, SYS_pidfd_getfd, SYS_bpf, SYS_userfaultfd,
      SYS_fanotify_init,
  };
  for (size_t i = 0; i < sizeof refused / sizeof *refused; i++) when_ret(&p, refused[i], RET_ERRNO(EPERM));

  b.n = 0;
  ld(&b, ARG(0));
  emit(&b, OP_JEQ, 0, 1, 0);
  ret(&b, RET_ALLOW);
  emit(&b, OP_JEQ, 0, 1, 0xFFFFFFFFu);
  ret(&b, RET_ERRNO(EPERM));
  ret(&b, RET_NOTIFY);
  when(&p, SYS_kill, &b);

  static const long asked[] = {
      SYS_tkill, SYS_tgkill, SYS_rt_sigqueueinfo, SYS_rt_tgsigqueueinfo, SYS_pidfd_open, SYS_pidfd_send_signal,
      SYS_kcmp, SYS_process_madvise, SYS_process_mrelease,
  };
  for (size_t i = 0; i < sizeof asked / sizeof *asked; i++) when_ret(&p, asked[i], RET_NOTIFY);

  static const long by_pid[] = {
      SYS_prlimit64, SYS_sched_setaffinity, SYS_sched_setscheduler, SYS_sched_setparam, SYS_sched_setattr, SYS_get_robust_list,
  };
  for (size_t i = 0; i < sizeof by_pid / sizeof *by_pid; i++) when_pid(&p, by_pid[i], 0);
  when_who(&p, SYS_setpriority, PRIO_USER);
  when_who(&p, SYS_getpriority, PRIO_USER);
  when_who(&p, SYS_ioprio_set, 3);

  /* F_SETOWN makes the kernel send SIGIO (or any F_SETSIG signal) to a process later; F_SETOWN_EX and the
   * FIOSETOWN and SIOCSPGRP ioctls take the owner through a pointer the supervisor cannot read. */
  b.n = 0;
  ld(&b, ARG(1));
  emit(&b, OP_JEQ, 0, 1, F_SETOWN);
  ret(&b, RET_NOTIFY);
  emit(&b, OP_JEQ, 0, 1, F_SETOWN_EX);
  ret(&b, RET_ERRNO(EPERM));
  ret(&b, RET_ALLOW);
  when(&p, SYS_fcntl, &b);

  b.n = 0;
  ld(&b, ARG(1));
  emit(&b, OP_JEQ, 0, 1, FIOSETOWN);
  ret(&b, RET_ERRNO(EPERM));
  emit(&b, OP_JEQ, 0, 1, SIOCSPGRP);
  ret(&b, RET_ERRNO(EPERM));
  emit(&b, OP_JEQ, 0, 1, TIOCSTI);
  ret(&b, RET_ERRNO(EPERM));
  ret(&b, RET_ALLOW);
  when(&p, SYS_ioctl, &b);

  b.n = 0;
  if (o.network) {
    ld(&b, ARG(0));
    emit(&b, OP_JEQ, 0, 1, AF_UNIX);
    ret(&b, RET_ERRNO(EACCES));
    ret(&b, RET_ALLOW);
  } else {
    ret(&b, RET_ERRNO(EACCES));
  }
  when(&p, SYS_socket, &b);

  /* MSG_FASTOPEN connects a TCP socket from sendto, sendmsg or sendmmsg; it is refused as when the host turns
   * TCP Fast Open off, so every connect goes through connect(2) and Landlock's port rules. */
  static const struct { long nr; int flags; } sends[] = {{SYS_sendto, 3}, {SYS_sendmsg, 2}, {SYS_sendmmsg, 3}};
  for (size_t i = 0; i < sizeof sends / sizeof *sends; i++) {
    b.n = 0;
    ld(&b, ARG(sends[i].flags));
    emit(&b, OP_JSET, 0, 1, MSG_FASTOPEN);
    ret(&b, RET_ERRNO(EOPNOTSUPP));
    ret(&b, RET_ALLOW);
    when(&p, sends[i].nr, &b);
  }

  if (o.count_tasks) {
    when_ret(&p, SYS_clone, RET_NOTIFY);
    when_ret(&p, SYS_clone3, RET_NOTIFY);
#ifdef SYS_fork
    when_ret(&p, SYS_fork, RET_NOTIFY);
#endif
#ifdef SYS_vfork
    when_ret(&p, SYS_vfork, RET_NOTIFY);
#endif
  }
  ret(&p, RET_ALLOW);
  free(b.v);
  if (p.n > BPF_MAXINSNS) fail("the seccomp filter is too long");
  return p;
}

static int install_filter(filter_opts o) {
  prog_t p = build_filter(o);
  struct sock_fprog fprog = {(unsigned short)p.n, p.v};
  int fd = (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &fprog);
  if (fd < 0) fail("cannot install the seccomp filter: %s", strerror(errno));
  free(p.v);
  return fd;
}

/* ---------- capabilities and limits ---------- */

static unsigned long long effective_caps(void) {
  char buf[8192];
  if (read_small("/proc/self/status", buf, sizeof buf) < 0) fail("cannot read this process's capabilities");
  char *line = strstr(buf, "\nCapEff:");
  if (!line) fail("cannot read this process's capabilities");
  return strtoull(line + 8, NULL, 16);
}

/* Even when the console runs as root the command gets no capabilities: Landlock does not stop a process with
 * CAP_SYS_PTRACE from reading other processes through /proc. */
static void drop_capabilities(void) {
  if (effective_caps() & (1ULL << CAP_SETPCAP)) {
    char buf[32];
    int last = 63;
    if (read_small("/proc/sys/kernel/cap_last_cap", buf, sizeof buf) > 0) last = atoi(buf);
    for (int cap = 0; cap <= last; cap++)
      if (prctl(PR_CAPBSET_DROP, cap, 0, 0, 0) != 0) fail("cannot drop capability %d: %s", cap, strerror(errno));
  }
  prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
  struct __user_cap_header_struct header = {_LINUX_CAPABILITY_VERSION_3, 0};
  struct __user_cap_data_struct data[2];
  memset(data, 0, sizeof data);
  if (syscall(SYS_capset, &header, data) != 0) fail("cannot clear capabilities: %s", strerror(errno));
  if (effective_caps() != 0) fail("capabilities are still held after dropping them");
}

static void set_limits(const policy_t *p) {
  struct rlimit core = {0, 0};
  setrlimit(RLIMIT_CORE, &core);
  if (p->file_size) {
    struct rlimit current;
    getrlimit(RLIMIT_FSIZE, &current);
    rlim_t size = (rlim_t)p->file_size;
    if (current.rlim_max != RLIM_INFINITY && current.rlim_max < size) size = current.rlim_max;
    struct rlimit capped = {size, size};
    if (setrlimit(RLIMIT_FSIZE, &capped) != 0) fail("cannot cap file size: %s", strerror(errno));
  }
}

/* ---------- cgroups ---------- */

static char *cg_mount;
static char *cg_home;
static char *payload_abs;
static char *payload_rel;
static size_t payload_rel_len;

static void unescape_mount(char *s) {
  char *out = s;
  for (char *in = s; *in; in++) {
    if (in[0] == '\\' && in[1] >= '0' && in[1] <= '7' && in[2] >= '0' && in[2] <= '7' && in[3] >= '0' && in[3] <= '7') {
      *out++ = (char)((in[1] - '0') * 64 + (in[2] - '0') * 8 + (in[3] - '0'));
      in += 3;
    } else {
      *out++ = *in;
    }
  }
  *out = 0;
}

static char *cgroup2_mount(void) {
  char *info = read_all("/proc/self/mountinfo", 4 << 20);
  if (!info) return NULL;
  char *found = NULL;
  for (char *save = NULL, *line = strtok_r(info, "\n", &save); line && !found; line = strtok_r(NULL, "\n", &save)) {
    char *sep = strstr(line, " - ");
    if (!sep || strncmp(sep + 3, "cgroup2 ", 8) != 0) continue;
    char *field = line;
    for (int i = 0; i < 4 && field; i++) {
      field = strchr(field, ' ');
      if (field) field++;
    }
    if (!field) continue;
    char *end = strchr(field, ' ');
    if (!end) continue;
    *end = 0;
    unescape_mount(field);
    found = xstrdup(field);
  }
  free(info);
  return found;
}

/* The cgroup v2 path of a process or thread, from /proc/<id>/cgroup; NULL with errno when it is gone. */
static bool cgroup_of(pid_t pid, char *out, size_t size) {
  char path[64], buf[4096];
  snprintf(path, sizeof path, pid ? "/proc/%d/cgroup" : "/proc/self/cgroup", pid);
  if (read_small(path, buf, sizeof buf) < 0) return false;
  char *line = buf;
  while (line && *line) {
    char *next = strchr(line, '\n');
    if (next) *next++ = 0;
    if (strncmp(line, "0::", 3) == 0) {
      snprintf(out, size, "%s", line + 3);
      return true;
    }
    line = next;
  }
  errno = ENOENT;
  return false;
}

static bool is_cgroup2(const char *dir) {
  struct statfs fs;
  return statfs(dir, &fs) == 0 && (unsigned long)fs.f_type == CGROUP2_SUPER_MAGIC;
}

static bool has_file(const char *dir, const char *name) {
  char *path = xprintf("%s/%s", dir, name);
  bool ok = access(path, F_OK) == 0;
  free(path);
  return ok;
}

static bool word_in(const char *list, const char *word) {
  size_t len = strlen(word);
  for (const char *s = list; (s = strstr(s, word)); s += len)
    if ((s == list || s[-1] == ' ') && (s[len] == 0 || s[len] == ' ' || s[len] == '\n')) return true;
  return false;
}

static bool tasks_fallback;
static bool memory_fallback;

static void set_cgroup_limit(const char *name, const char *value) {
  char *path = xprintf("%s/%s", payload_abs, name);
  int err = write_text(path, value);
  if (err) fail("cannot set %s on the sandbox's cgroup: %s", name, strerror(-err));
  free(path);
}

static void join_cgroup(const char *dir) {
  char *procs = xprintf("%s/cgroup.procs", dir);
  char pid[32];
  snprintf(pid, sizeof pid, "%d", getpid());
  int err = write_text(procs, pid);
  if (err) fail("cannot move into the cgroup %s: %s", dir, strerror(-err));
  free(procs);
}

/* Puts the supervisor in <home>/supervisor and prepares <home>/sandbox, whose cgroup path is the sandbox's
 * identity: a process belongs to the sandbox when its cgroup is that folder or beneath it. The command's limits
 * go on <home>/sandbox, so the supervisor keeps running when the command hits them. */
static void setup_cgroup(const policy_t *p) {
  cg_mount = cgroup2_mount();
  if (!cg_mount) fail("no cgroup v2 file system is mounted");
  size_t mlen = strlen(cg_mount);
  if (strcmp(cg_mount, "/") == 0) mlen = 0;
  if (strncmp(p->cgroup, cg_mount, strlen(cg_mount)) != 0 || (p->cgroup[mlen] != '/' && p->cgroup[mlen] != 0)) fail("the cgroup %s is not under %s", p->cgroup, cg_mount);
  cg_home = p->cgroup;
  const char *rel = p->cgroup + mlen;
  char current[PATH_MAX];
  if (p->cgroup_create) {
    if (mkdir(cg_home, 0755) < 0 && errno != EEXIST) fail("cannot create the cgroup %s: %s", cg_home, strerror(errno));
    if (!is_cgroup2(cg_home)) fail("%s is not in a cgroup v2 file system", cg_home);
    join_cgroup(cg_home);
  }
  if (!is_cgroup2(cg_home)) fail("%s is not in a cgroup v2 file system", cg_home);
  if (!cgroup_of(0, current, sizeof current) || strcmp(current, rel) != 0) fail("the launcher runs in the cgroup %s, not %s", cgroup_of(0, current, sizeof current) ? current : "unknown", rel);
  char *sup = xprintf("%s/supervisor", cg_home);
  payload_abs = xprintf("%s/sandbox", cg_home);
  if (mkdir(sup, 0755) < 0 && errno != EEXIST) fail("cannot create the cgroup %s: %s", sup, strerror(errno));
  if (mkdir(payload_abs, 0755) < 0 && errno != EEXIST) fail("cannot create the cgroup %s: %s", payload_abs, strerror(errno));
  join_cgroup(sup);
  payload_rel = xprintf("%s/sandbox", rel);
  payload_rel_len = strlen(payload_rel);
  char *available = xprintf("%s/cgroup.controllers", cg_home);
  char controllers[1024] = "";
  read_small(available, controllers, sizeof controllers);
  free(available);
  char *subtree = xprintf("%s/cgroup.subtree_control", cg_home);
  static const char *wanted[] = {"memory", "pids", "cpu", "io"};
  for (size_t i = 0; i < 4; i++) {
    if (!word_in(controllers, wanted[i])) continue;
    char *add = xprintf("+%s", wanted[i]);
    write_text(subtree, add);
    free(add);
  }
  free(subtree);
  char value[64];
  if (p->memory && has_file(payload_abs, "memory.max")) {
    snprintf(value, sizeof value, "%lld", p->memory);
    set_cgroup_limit("memory.max", value);
    if (has_file(payload_abs, "memory.swap.max")) set_cgroup_limit("memory.swap.max", "0");
  } else if (p->memory) {
    memory_fallback = true;
  }
  if (p->tasks && has_file(payload_abs, "pids.max")) {
    snprintf(value, sizeof value, "%lld", p->tasks);
    set_cgroup_limit("pids.max", value);
  } else if (p->tasks) {
    tasks_fallback = true;
  }
  if (p->cpu_percent && has_file(payload_abs, "cpu.max")) {
    snprintf(value, sizeof value, "%lld 100000", p->cpu_percent * 1000);
    set_cgroup_limit("cpu.max", value);
  }
  if (p->io_weight && has_file(payload_abs, "io.weight")) {
    snprintf(value, sizeof value, "default %lld", p->io_weight);
    set_cgroup_limit("io.weight", value);
  }
  free(sup);
}

static bool payload_populated(void) {
  char path[PATH_MAX], buf[256];
  snprintf(path, sizeof path, "%s/cgroup.events", payload_abs);
  if (read_small(path, buf, sizeof buf) < 0) return false;
  char *line = strstr(buf, "populated ");
  return line && line[10] == '1';
}

/* cgroup.kill sends SIGKILL to every process in the cgroup and beneath it, including ones forking meanwhile. */
static void kill_payload(void) {
  if (!payload_abs) return;
  char *file = xprintf("%s/cgroup.kill", payload_abs);
  int err = write_text(file, "1");
  free(file);
  if (err != -ENOENT) return;
  char *procs = xprintf("%s/cgroup.procs", payload_abs);
  for (int round = 0; round < 100; round++) {
    char *list = read_all(procs, 16 << 20);
    if (!list || !*list) {
      free(list);
      break;
    }
    for (char *save = NULL, *line = strtok_r(list, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) kill(atoi(line), SIGKILL);
    free(list);
  }
  free(procs);
}

/* ---------- membership ---------- */

static pid_t probe_child;

static int member(pid_t pid) {
  char path[PATH_MAX];
  if (!payload_rel) return pid == probe_child ? 1 : 0;
  if (!cgroup_of(pid, path, sizeof path)) return errno == ENOENT || errno == ESRCH ? -ESRCH : 0;
  return strncmp(path, payload_rel, payload_rel_len) == 0 && (path[payload_rel_len] == 0 || path[payload_rel_len] == '/');
}

/* 0 when pid is a live process or thread of this sandbox, else -EPERM or -ESRCH. A pidfd pins the process
 * while its cgroup is read, so the answer is about the process that was alive throughout. */
static int check_target(pid_t pid) {
  if (pid <= 0) return -ESRCH;
  int pin = sys_pidfd_open(pid, 0);
  if (pin < 0 && errno == ESRCH) return -ESRCH;
  int m = member(pid);
  int r = m < 0 ? m : m == 0 ? -EPERM : 0;
  if (r == 0 && pin >= 0 && sys_pidfd_send_signal(pin, 0, 0) < 0 && errno == ESRCH) r = -ESRCH;
  if (pin >= 0) close(pin);
  return r;
}

static pid_t pgrp_of(pid_t pid) {
  char path[64], buf[1024];
  snprintf(path, sizeof path, "/proc/%d/stat", pid);
  if (read_small(path, buf, sizeof buf) < 0) return -1;
  char *close_paren = strrchr(buf, ')');
  char state;
  int ppid, pgrp;
  if (!close_paren || sscanf(close_paren + 1, " %c %d %d", &state, &ppid, &pgrp) != 3) return -1;
  return pgrp;
}

/* A process group never spans sandboxes: each sandbox starts in its own session, and setpgid() only joins
 * groups of the caller's session. So a group belongs to the sandbox when any of its processes does. */
static int check_group(pid_t pgid) {
  if (pgid <= 0) return -ESRCH;
  if (pgrp_of(pgid) == pgid) return check_target(pgid);
  if (!payload_abs) return -EPERM;
  char *procs = xprintf("%s/cgroup.procs", payload_abs);
  char *list = read_all(procs, 16 << 20);
  free(procs);
  int r = -EPERM;
  if (list)
    for (char *save = NULL, *line = strtok_r(list, "\n", &save); line && r; line = strtok_r(NULL, "\n", &save))
      if (pgrp_of(atoi(line)) == pgid) r = 0;
  free(list);
  return r;
}

/* The process a pidfd (or, for pidfd_send_signal, an fd of a /proc/<pid> folder) in another process refers to. */
static pid_t fd_target(pid_t caller, int fd, bool proc_dirs) {
  char path[96], buf[512], link[256];
  if (fd < 0) return -EBADF;
  snprintf(path, sizeof path, "/proc/%d/fd/%d", caller, fd);
  ssize_t n = readlink(path, link, sizeof link - 1);
  if (n < 0) return errno == ENOENT ? -EBADF : -EPERM;
  link[n] = 0;
  if (strcmp(link, "anon_inode:[pidfd]") == 0 || strncmp(link, "pidfd:", 6) == 0) {
    snprintf(path, sizeof path, "/proc/%d/fdinfo/%d", caller, fd);
    if (read_small(path, buf, sizeof buf) < 0) return -EPERM;
    char *line = strstr(buf, "\nPid:");
    if (!line) return -EBADF;
    int pid = atoi(line + 5);
    return pid > 0 ? pid : -ESRCH;
  }
  if (proc_dirs && strncmp(link, "/proc/", 6) == 0) {
    char *end;
    long pid = strtol(link + 6, &end, 10);
    if (end != link + 6 && *end == 0 && pid > 0) return (pid_t)pid;
  }
  return -EBADF;
}

/* ---------- the supervisor ---------- */

static int listener = -1;
static long long tasks_limit;
static atomic_int stop_reason;
static char stop_message[512];
static pthread_mutex_t stop_lock = PTHREAD_MUTEX_INITIALIZER;

static void stop_sandbox(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void stop_sandbox(const char *fmt, ...) {
  pthread_mutex_lock(&stop_lock);
  if (!atomic_load(&stop_reason)) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(stop_message, sizeof stop_message, fmt, ap);
    va_end(ap);
    atomic_store(&stop_reason, 1);
  }
  pthread_mutex_unlock(&stop_lock);
  kill_payload();
}

static long count_lines(const char *path) {
  char *text = read_all(path, 64 << 20);
  if (!text) return -1;
  long n = 0;
  for (char *s = text; *s; s++)
    if (*s == '\n') n++;
  free(text);
  return n;
}

static int as_pid(__u64 v) { return (int)(int32_t)(uint32_t)v; }

enum { ANSWER_CONTINUE, ANSWER_VALUE, ANSWER_DONE };

/* Decides one notification. Returns ANSWER_CONTINUE to let the kernel run the call, ANSWER_VALUE with *value
 * (negative errno or a result), or ANSWER_DONE when the answer was already sent. */
static int decide(const struct seccomp_notif *req, long long *value) {
  const __u64 *a = req->data.args;
  pid_t caller = (pid_t)req->pid;
  int r;
  switch (req->data.nr) {
    case SYS_kill: {
      int pid = as_pid(a[0]);
      r = pid > 0 ? check_target(pid) : pid == 0 ? 0 : pid == -1 ? -EPERM : check_group(-pid);
      break;
    }
    case SYS_tkill:
    case SYS_rt_sigqueueinfo:
      r = as_pid(a[0]) > 0 ? check_target(as_pid(a[0])) : 0;
      break;
    case SYS_tgkill:
    case SYS_rt_tgsigqueueinfo:
      r = as_pid(a[1]) > 0 ? check_target(as_pid(a[1])) : 0;
      break;
    case SYS_prlimit64:
    case SYS_sched_setaffinity:
    case SYS_sched_setscheduler:
    case SYS_sched_setparam:
    case SYS_sched_setattr:
    case SYS_get_robust_list:
      r = as_pid(a[0]) > 0 ? check_target(as_pid(a[0])) : 0;
      break;
    case SYS_kcmp:
      r = as_pid(a[0]) > 0 ? check_target(as_pid(a[0])) : 0;
      if (r == 0 && as_pid(a[1]) > 0) r = check_target(as_pid(a[1]));
      break;
    case SYS_setpriority:
    case SYS_getpriority: {
      int which = as_pid(a[0]), who = as_pid(a[1]);
      if (which == PRIO_USER) r = req->data.nr == SYS_setpriority ? -EPERM : 0;
      else if (who == 0) r = 0;
      else if (which == PRIO_PROCESS) r = check_target(who);
      else if (which == PRIO_PGRP) r = check_group(who);
      else r = 0;
      break;
    }
    case SYS_ioprio_set: {
      int which = as_pid(a[0]), who = as_pid(a[1]);
      if (which == 3) r = -EPERM;
      else if (who == 0) r = 0;
      else if (which == 1) r = check_target(who);
      else if (which == 2) r = check_group(who);
      else r = 0;
      break;
    }
    case SYS_fcntl: {
      int owner = as_pid(a[2]);
      r = owner > 0 ? check_target(owner) : owner == 0 ? 0 : check_group(-owner);
      break;
    }
    case SYS_process_madvise:
    case SYS_process_mrelease: {
      pid_t target = fd_target(caller, as_pid(a[0]), false);
      r = target > 0 ? check_target(target) : target == -EBADF ? 0 : target;
      break;
    }
    case SYS_pidfd_open: {
      /* Done here and handed over with ADDFD, so the check and the open are about the same process. */
      int pid = as_pid(a[0]);
      unsigned flags = (unsigned)a[1];
      if (pid <= 0) return ANSWER_CONTINUE;
      int fd = sys_pidfd_open(pid, flags);
      if (fd < 0) {
        *value = -errno;
        return ANSWER_VALUE;
      }
      r = member(pid);
      r = r < 0 ? r : r == 0 ? -EPERM : sys_pidfd_send_signal(fd, 0, 0) < 0 && errno == ESRCH ? -ESRCH : 0;
      if (r < 0) {
        close(fd);
        *value = r;
        return ANSWER_VALUE;
      }
      struct seccomp_notif_addfd add = {req->id, SECCOMP_ADDFD_FLAG_SEND, (uint32_t)fd, 0, O_CLOEXEC};
      int added = ioctl(listener, SECCOMP_IOCTL_NOTIF_ADDFD, &add);
      int err = errno;
      close(fd);
      if (added >= 0 || err == ENOENT) return ANSWER_DONE;
      *value = -err;
      return ANSWER_VALUE;
    }
    case SYS_pidfd_send_signal: {
      /* The fd is resolved here and the signal sent through the supervisor's own pidfd, so swapping the fd in
       * another thread after the check cannot redirect it. A siginfo pointer cannot be read here, so it is refused. */
      if (a[2] != 0) {
        *value = -EPERM;
        return ANSWER_VALUE;
      }
      pid_t target = fd_target(caller, as_pid(a[0]), true);
      if (ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &req->id) < 0) return ANSWER_DONE;
      if (target < 0) {
        *value = target;
        return ANSWER_VALUE;
      }
      int fd = sys_pidfd_open(target, 0);
      if (fd < 0) {
        *value = -errno;
        return ANSWER_VALUE;
      }
      r = member(target);
      if (r <= 0) {
        close(fd);
        *value = r < 0 ? r : -EPERM;
        return ANSWER_VALUE;
      }
      *value = sys_pidfd_send_signal(fd, as_pid(a[1]), (unsigned)a[3]) < 0 ? -errno : 0;
      close(fd);
      return ANSWER_VALUE;
    }
    default:
      if (tasks_limit && (req->data.nr == SYS_clone || req->data.nr == SYS_clone3
#ifdef SYS_fork
                          || req->data.nr == SYS_fork
#endif
#ifdef SYS_vfork
                          || req->data.nr == SYS_vfork
#endif
                          )) {
        char *threads = xprintf("%s/cgroup.threads", payload_abs);
        long n = count_lines(threads);
        free(threads);
        r = n >= tasks_limit ? -EAGAIN : 0;
        break;
      }
      r = -EPERM;
  }
  if (r < 0) {
    *value = r;
    return ANSWER_VALUE;
  }
  return ANSWER_CONTINUE;
}

static void serve_one(struct seccomp_notif *req, size_t req_size, struct seccomp_notif_resp *resp, size_t resp_size) {
  memset(req, 0, req_size);
  if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, req) < 0) return;
  long long value = 0;
  int answer = decide(req, &value);
  if (answer == ANSWER_DONE) return;
  memset(resp, 0, resp_size);
  resp->id = req->id;
  if (answer == ANSWER_CONTINUE) {
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &req->id) < 0) return;
    resp->flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
  } else if (value < 0) {
    resp->error = (int32_t)value;
  } else {
    resp->val = value;
  }
  ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, resp);
}

/* ---------- the watchdog: disk always, memory when the memory controller is missing ---------- */

typedef struct {
  long long bytes;
  long long files;
  bool too_deep;
} usage_t;

static void walk(int dirfd, int depth, usage_t *u) {
  if (depth > MAX_DEPTH) {
    u->too_deep = true;
    close(dirfd);
    return;
  }
  DIR *dir = fdopendir(dirfd);
  if (!dir) {
    close(dirfd);
    return;
  }
  struct dirent *entry;
  while ((entry = readdir(dir)) && !u->too_deep) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    struct stat st;
    if (fstatat(dirfd, entry->d_name, &st, AT_SYMLINK_NOFOLLOW) < 0) continue;
    u->files++;
    u->bytes += (long long)st.st_blocks * 512;
    if (S_ISDIR(st.st_mode)) {
      int child = openat(dirfd, entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (child >= 0) walk(child, depth + 1, u);
    }
  }
  closedir(dir);
}

static const policy_t *watched;

static void check_disk(void) {
  usage_t u = {0, 0, false};
  for (size_t i = 0; i < watched->nwatch; i++) {
    int fd = open(watched->watch[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd >= 0) walk(fd, 0, &u);
  }
  if (u.too_deep) stop_sandbox("stopped: the session's folders nest deeper than %d levels", MAX_DEPTH);
  else if (watched->disk_bytes && u.bytes > watched->disk_bytes)
    stop_sandbox("stopped: the session's folders use %lld MB, over its disk limit of %lld MB", u.bytes >> 20, watched->disk_bytes >> 20);
  else if (watched->disk_files && u.files > watched->disk_files)
    stop_sandbox("stopped: the session's folders hold %lld files and folders, over its limit of %lld", u.files, watched->disk_files);
}

static void check_memory(void) {
  char *procs = xprintf("%s/cgroup.procs", payload_abs);
  char *list = read_all(procs, 16 << 20);
  free(procs);
  if (!list) return;
  long page = sysconf(_SC_PAGESIZE);
  long long total = 0, largest = 0;
  pid_t hog = 0;
  for (char *save = NULL, *line = strtok_r(list, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
    char path[64], buf[256];
    pid_t pid = atoi(line);
    snprintf(path, sizeof path, "/proc/%d/statm", pid);
    if (read_small(path, buf, sizeof buf) < 0) continue;
    long long size, resident;
    if (sscanf(buf, "%lld %lld", &size, &resident) != 2) continue;
    resident *= page;
    total += resident;
    if (resident > largest) {
      largest = resident;
      hog = pid;
    }
  }
  free(list);
  if (total <= watched->memory || !hog) return;
  int fd = sys_pidfd_open(hog, 0);
  if (fd < 0) return;
  if (member(hog) == 1 && sys_pidfd_send_signal(fd, SIGKILL, 0) == 0)
    say("stopped process %d, the largest of the session at %lld MB: the session used %lld MB, over its memory limit of %lld MB", hog, largest >> 20, total >> 20, watched->memory >> 20);
  close(fd);
}

static void *watchdog(void *arg) {
  (void)arg;
  long long last_disk = now_ms();
  bool disk = watched->nwatch && (watched->disk_bytes || watched->disk_files);
  long tick = memory_fallback ? MEMORY_POLL_MS : (long)(watched->disk_check_ms < 1000 ? watched->disk_check_ms : 1000);
  for (;;) {
    sleep_ms(tick);
    if (atomic_load(&stop_reason)) continue;
    if (memory_fallback) check_memory();
    if (disk && now_ms() - last_disk >= watched->disk_check_ms) {
      check_disk();
      last_disk = now_ms();
    }
  }
  return NULL;
}

/* ---------- the child ---------- */

static void send_fd(int sock, int fd) {
  char data = 'L';
  struct iovec iov = {&data, 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } control;
  memset(&control, 0, sizeof control);
  struct msghdr msg = {0};
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = control.buf;
  msg.msg_controllen = sizeof control.buf;
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  c->cmsg_level = SOL_SOCKET;
  c->cmsg_type = SCM_RIGHTS;
  c->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(c), &fd, sizeof fd);
  if (sendmsg(sock, &msg, MSG_NOSIGNAL) < 0) fail("cannot hand the seccomp listener to the supervisor: %s", strerror(errno));
}

static int recv_fd(int sock) {
  char data;
  struct iovec iov = {&data, 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } control;
  struct msghdr msg = {0};
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = control.buf;
  msg.msg_controllen = sizeof control.buf;
  ssize_t n;
  do n = recvmsg(sock, &msg, MSG_CMSG_CLOEXEC);
  while (n < 0 && errno == EINTR);
  if (n <= 0) return -1;
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  if (!c || c->cmsg_type != SCM_RIGHTS) return -1;
  int fd;
  memcpy(&fd, CMSG_DATA(c), sizeof fd);
  return fd;
}

static void exec_command(const policy_t *p) {
  const char *bin = p->argv[0];
  int err = ENOENT;
  if (strchr(bin, '/')) {
    execve(bin, p->argv, p->env);
    err = errno;
  } else {
    char *paths = xstrdup(p->path_env);
    for (char *save = NULL, *dir = strtok_r(paths, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
      char *full = xprintf("%s/%s", *dir ? dir : ".", bin);
      execve(full, p->argv, p->env);
      if (errno != ENOENT && errno != ENOTDIR) err = errno;
      free(full);
    }
  }
  say("cannot run %s: %s", bin, strerror(err));
  _exit(err == ENOENT ? EXIT_NOT_FOUND : EXIT_LAUNCH_FAILED);
}

static void child_main(const policy_t *p, int sock, const sigset_t *mask, pid_t supervisor) {
  sigprocmask(SIG_SETMASK, mask, NULL);
  if (setsid() < 0) fail("cannot start a new session: %s", strerror(errno));
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != supervisor) _exit(EXIT_LAUNCH_FAILED);
  join_cgroup(payload_abs);
  set_limits(p);
  int abi = usable_abi(p->max_abi);
  int ruleset = build_ruleset(p, abi);
  drop_capabilities();
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) fail("cannot set no_new_privs: %s", strerror(errno));
  int fd = install_filter((filter_opts){p->network, tasks_fallback});
  send_fd(sock, fd);
  close(fd);
  close(sock);
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0) fail("cannot restrict this process with Landlock: %s", strerror(errno));
  close(ruleset);
  if (chdir(p->cwd) < 0) fail("cannot enter %s: %s", p->cwd, strerror(errno));
  if (syscall(SYS_close_range, 3, ~0U, 0) < 0)
    for (int i = 3; i < 65536; i++) close(i);
  exec_command(p);
}

/* ---------- run ---------- */

static void finish(int status) {
  if (atomic_load(&stop_reason)) {
    pthread_mutex_lock(&stop_lock);
    say("%s", stop_message);
    _exit(EXIT_LIMIT);
  }
  if (WIFEXITED(status)) _exit(WEXITSTATUS(status));
  int sig = WIFSIGNALED(status) ? WTERMSIG(status) : SIGKILL;
  signal(sig, SIG_DFL);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
  raise(sig);
  _exit(128 + sig);
}

static void reap(pid_t child, bool *done, int *status) {
  int st;
  pid_t w;
  while ((w = waitpid(-1, &st, WNOHANG)) > 0)
    if (w == child) {
      *done = true;
      *status = st;
    }
}

static void drain_payload(pid_t child, bool *done, int *status) {
  kill_payload();
  for (int i = 0; i < 500 && payload_populated(); i++) {
    reap(child, done, status);
    sleep_ms(10);
  }
  reap(child, done, status);
  rmdir(payload_abs);
}

static int cmd_run(const char *file) {
  policy_t p;
  read_policy(file, &p);
  if (!p.cgroup) fail("the policy needs a cgroup: the sandbox's cgroup is how the supervisor tells its processes apart");
  pid_t parent = getppid();
  prctl(PR_SET_PDEATHSIG, SIGTERM);
  if (getppid() != parent) fail("the console exited before the sandbox started");
  struct rlimit core = {0, 0};
  setrlimit(RLIMIT_CORE, &core);
  usable_abi(p.max_abi);
  setup_cgroup(&p);
  tasks_limit = tasks_fallback ? p.tasks : 0;
  watched = &p;

  sigset_t mask, old;
  sigemptyset(&mask);
  sigaddset(&mask, SIGCHLD);
  sigaddset(&mask, SIGTERM);
  sigaddset(&mask, SIGINT);
  sigaddset(&mask, SIGHUP);
  sigaddset(&mask, SIGQUIT);
  sigprocmask(SIG_BLOCK, &mask, &old);
  int sigfd = signalfd(-1, &mask, SFD_CLOEXEC | SFD_NONBLOCK);
  if (sigfd < 0) fail("cannot watch signals: %s", strerror(errno));
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv) < 0) fail("cannot make a socket pair: %s", strerror(errno));
  prctl(PR_SET_CHILD_SUBREAPER, 1);
  pid_t self = getpid();
  pid_t child = fork();
  if (child < 0) fail("cannot fork: %s", strerror(errno));
  if (child == 0) {
    close(sv[0]);
    close(sigfd);
    child_main(&p, sv[1], &old, self);
  }
  close(sv[1]);
  signal(SIGPIPE, SIG_IGN);
  listener = recv_fd(sv[0]);
  close(sv[0]);
  if (listener >= 0) {
    uint64_t flags = SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP;
    ioctl(listener, SECCOMP_IOCTL_NOTIF_SET_FLAGS, flags);
    pthread_t thread;
    if ((memory_fallback || (p.nwatch && (p.disk_bytes || p.disk_files))) && pthread_create(&thread, NULL, watchdog, NULL) != 0) {
      say("cannot start the watchdog");
      kill_payload();
    }
  }
  struct seccomp_notif_sizes sizes;
  if (syscall(SYS_seccomp, SECCOMP_GET_NOTIF_SIZES, 0, &sizes) < 0) {
    sizes.seccomp_notif = sizeof(struct seccomp_notif);
    sizes.seccomp_notif_resp = sizeof(struct seccomp_notif_resp);
  }
  size_t req_size = sizes.seccomp_notif > sizeof(struct seccomp_notif) ? sizes.seccomp_notif : sizeof(struct seccomp_notif);
  size_t resp_size = sizes.seccomp_notif_resp > sizeof(struct seccomp_notif_resp) ? sizes.seccomp_notif_resp : sizeof(struct seccomp_notif_resp);
  struct seccomp_notif *req = xmalloc(req_size);
  struct seccomp_notif_resp *resp = xmalloc(resp_size);

  bool done = false;
  int status = 0;
  while (!done) {
    struct pollfd fds[2] = {{sigfd, POLLIN, 0}, {listener, POLLIN, 0}};
    int nfds = listener >= 0 ? 2 : 1;
    if (poll(fds, (nfds_t)nfds, -1) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (nfds == 2 && (fds[1].revents & POLLIN)) serve_one(req, req_size, resp, resp_size);
    else if (nfds == 2 && (fds[1].revents & (POLLHUP | POLLERR | POLLNVAL))) {
      close(listener);
      listener = -1;
    }
    if (fds[0].revents & POLLIN) {
      struct signalfd_siginfo info;
      while (read(sigfd, &info, sizeof info) == (ssize_t)sizeof info) {
        int sig = (int)info.ssi_signo;
        if (sig == SIGCHLD) continue;
        if (getppid() != parent) kill_payload();
        else kill(child, sig);
      }
      reap(child, &done, &status);
    }
  }
  drain_payload(child, &done, &status);
  finish(status);
  return 0;
}

/* ---------- probe ---------- */

static void json_str(FILE *out, const char *s) {
  if (!s) {
    fputs("null", out);
    return;
  }
  fputc('"', out);
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') fprintf(out, "\\%c", c);
    else if (c < 0x20) fprintf(out, "\\u%04x", c);
    else fputc(c, out);
  }
  fputc('"', out);
}

static void json_words(FILE *out, const char *words) {
  fputc('[', out);
  bool first = true;
  char *copy = xstrdup(words ? words : "");
  for (char *save = NULL, *w = strtok_r(copy, " \n", &save); w; w = strtok_r(NULL, " \n", &save)) {
    if (!first) fputc(',', out);
    json_str(out, w);
    first = false;
  }
  free(copy);
  fputc(']', out);
}

/* Tries the real thing in a child: the filter, the listener, Landlock, and one emulated and one checked call. */
static const char *trial(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv) < 0) return "cannot make a socket pair";
  pid_t self = getpid();
  pid_t child = fork();
  if (child < 0) return "cannot fork";
  if (child == 0) {
    close(sv[0]);
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != self) _exit(1);
    const char *msg = "ok";
    policy_t p;
    memset(&p, 0, sizeof p);
    rule_t proc = {"/proc", ACCESS_READ, false, false};
    p.rules = &proc;
    p.nrules = 1;
    p.network = true;
    int ruleset = build_ruleset(&p, usable_abi(0));
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) fail("cannot set no_new_privs: %s", strerror(errno));
    int fd = install_filter((filter_opts){true, false});
    send_fd(sv[1], fd);
    close(fd);
    if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0) fail("cannot restrict this process with Landlock: %s", strerror(errno));
    if (socket(AF_UNIX, SOCK_STREAM, 0) >= 0) msg = "the seccomp filter did not refuse a Unix socket";
    else if (opendir("/")) msg = "Landlock did not refuse a folder outside the rules";
    else if (kill(getpid(), 0) != 0) msg = "the supervisor did not allow a signal to the sandbox itself";
    else if (kill(self, 0) == 0 || errno != EPERM) msg = "the supervisor did not refuse a signal outside the sandbox";
    else if (sys_pidfd_open(getpid(), 0) < 0) msg = "the supervisor could not hand over a pidfd";
    if (send(sv[1], msg, strlen(msg), MSG_NOSIGNAL) < 0) _exit(1);
    _exit(0);
  }
  close(sv[1]);
  probe_child = child;
  listener = recv_fd(sv[0]);
  struct seccomp_notif req;
  struct seccomp_notif_resp resp;
  static char answer[512];
  answer[0] = 0;
  for (;;) {
    struct pollfd fds[2] = {{sv[0], POLLIN, 0}, {listener, POLLIN, 0}};
    if (poll(fds, listener >= 0 ? 2 : 1, 5000) <= 0) {
      snprintf(answer, sizeof answer, "the trial sandbox did not answer");
      break;
    }
    if (listener >= 0 && (fds[1].revents & POLLIN)) {
      serve_one(&req, sizeof req, &resp, sizeof resp);
      continue;
    }
    if (fds[0].revents & (POLLIN | POLLHUP)) {
      ssize_t n = recv(sv[0], answer, sizeof answer - 1, 0);
      answer[n > 0 ? n : 0] = 0;
      break;
    }
  }
  close(sv[0]);
  kill(child, SIGKILL);
  waitpid(child, NULL, 0);
  if (listener >= 0) close(listener);
  listener = -1;
  if (!answer[0]) return "the trial sandbox exited without an answer";
  return strcmp(answer, "ok") == 0 ? NULL : xstrdup(answer);
}

static int cmd_probe(const char *parent) {
  const char *reason = NULL;
  int abi = landlock_abi(&reason);
  bool landlock = abi >= MIN_ABI;
  if (abi >= 0 && abi < MIN_ABI) reason = xprintf("Landlock ABI %d is too old; the sandbox needs ABI %d or later (Linux 6.2+)", abi, MIN_ABI);
  bool works = false;
  if (landlock) {
    int pipefd[2];
    if (pipe(pipefd) == 0) {
      pid_t pid = fork();
      if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], 2);
        const char *problem = trial();
        if (problem) dprintf(2, "seyali-sandbox: %s\n", problem);
        _exit(problem ? 1 : 0);
      }
      close(pipefd[1]);
      char buf[1024];
      ssize_t used = 0, n;
      while ((n = read(pipefd[0], buf + used, sizeof buf - 1 - (size_t)used)) > 0) used += n;
      buf[used > 0 ? used : 0] = 0;
      close(pipefd[0]);
      int status = 0;
      waitpid(pid, &status, 0);
      works = WIFEXITED(status) && WEXITSTATUS(status) == 0;
      if (!works) {
        char *msg = buf;
        if (strncmp(msg, "seyali-sandbox: ", 16) == 0) msg += 16;
        char *nl = strchr(msg, '\n');
        if (nl) *nl = 0;
        reason = *msg ? xstrdup(msg) : "the trial sandbox failed";
      }
    }
  }
  char scope[32] = "";
  read_small("/proc/sys/kernel/yama/ptrace_scope", scope, sizeof scope);
  struct utsname uts;
  uname(&uts);
  char *mount = cgroup2_mount();
  char self[PATH_MAX];
  bool has_self = mount && cgroup_of(0, self, sizeof self);
  char *manager = NULL;
  char controllers[1024] = "";
  if (has_self) {
    char *at = strstr(self, "/user@");
    char *end = at ? strstr(at, ".service") : NULL;
    if (end && (end[8] == 0 || end[8] == '/')) {
      manager = xstrdup(self);
      manager[end + 8 - self] = 0;
    }
  }
  /* A login shell sits in session-N.scope, outside the user manager, yet systemd-run --user still reaches it.
     Find the manager by uid so the probe answers the same from a shell as from the console's service. */
  if (mount && !manager) {
    char *candidate = xprintf("/user.slice/user-%u.slice/user@%u.service", (unsigned)getuid(), (unsigned)getuid());
    char *full = xprintf("%s%s", strcmp(mount, "/") == 0 ? "" : mount, candidate);
    if (is_cgroup2(full)) manager = candidate;
    else free(candidate);
    free(full);
  }
  if (manager) {
    char *file = xprintf("%s%s/cgroup.controllers", strcmp(mount, "/") == 0 ? "" : mount, manager);
    read_small(file, controllers, sizeof controllers);
    free(file);
  }
  char parent_controllers[1024] = "";
  bool parent_ok = false;
  if (parent) {
    char *file = xprintf("%s/cgroup.subtree_control", parent);
    read_small(file, parent_controllers, sizeof parent_controllers);
    free(file);
    parent_ok = is_cgroup2(parent) && access(parent, W_OK) == 0;
  }
  FILE *out = stdout;
  fprintf(out, "{\"ok\":%s,\"landlock\":%s,\"abi\":", works ? "true" : "false", landlock ? "true" : "false");
  if (abi >= 0) fprintf(out, "%d", abi);
  else fputs("null", out);
  fprintf(out, ",\"seccomp\":%s,\"notify\":%s,\"reason\":", works ? "true" : "false", works ? "true" : "false");
  json_str(out, works ? NULL : reason ? reason : "unknown");
  fputs(",\"ptraceScope\":", out);
  if (scope[0]) fprintf(out, "%d", atoi(scope));
  else fputs("null", out);
  fputs(",\"kernel\":", out);
  json_str(out, uts.release);
  fputs(",\"arch\":", out);
  json_str(out, ARCH_NAME);
  fputs(",\"version\":", out);
  json_str(out, VERSION);
  fputs(",\"cgroup\":{\"mount\":", out);
  json_str(out, mount);
  fputs(",\"self\":", out);
  json_str(out, has_self ? self : NULL);
  fputs(",\"userManager\":", out);
  json_str(out, manager);
  fputs(",\"controllers\":", out);
  json_words(out, controllers);
  fputs(",\"parent\":", out);
  json_str(out, parent);
  fprintf(out, ",\"parentWritable\":%s,\"parentControllers\":", parent_ok ? "true" : "false");
  json_words(out, parent_controllers);
  fputs("}}\n", out);
  fflush(out);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "version") == 0) {
    printf("seyali-sandbox %s\n", VERSION);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "probe") == 0) return cmd_probe(NULL);
  if (argc == 4 && strcmp(argv[1], "probe") == 0 && strcmp(argv[2], "--cgroup-parent") == 0) return cmd_probe(argv[3]);
  if (argc == 4 && strcmp(argv[1], "run") == 0 && strcmp(argv[2], "--policy") == 0) return cmd_run(argv[3]);
  dprintf(2, "usage: seyali-sandbox run --policy FILE | probe [--cgroup-parent DIR] | version\n");
  return 2;
}
