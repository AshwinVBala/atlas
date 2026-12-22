# Self-host Seyali on one server

This guide runs the whole Seyali platform on one Linux server with an NVIDIA A100 40GB allocated to it. Every name lives under `internal.paraframes.org`. Read `SETUP_SEYALI_AGENT.md` for what each part does; this guide is the order to stand it up in.

## What runs where

| Name | What | Who reaches it |
|---|---|---|
| `den.internal.paraframes.org` | Den web: desktop sign-in, organization admin, installer page | laptops |
| `api.den.internal.paraframes.org` | Den API. Den always names its API `api.<web host>`, and the desktop app requires that name. | laptops |
| `ai.internal.paraframes.org` | Den AI Gateway: every model, for desktop users and for the console | laptops, the console |
| `seyali-admin.internal.paraframes.org` | Seyali Admin Console and Seyali Guard, for terminal users | admins, the `seyali` CLI |
| `gpu.internal.paraframes.org` | vLLM on the A100, port 8000, plain HTTP | Den and the console only |
| `db.internal.paraframes.org` | MySQL for Den, port 3306 | Den only |

```
server 10.0.0.20
├─ Docker   vLLM on the A100 (pinned by UUID)      gpu.internal.paraframes.org:8000
├─ Docker   MySQL 8.4                              db.internal.paraframes.org:3306
├─ systemd  Seyali Admin Console (Node 24)         10.0.0.20:8787
└─ k3s      Traefik on :443
              ├─ den-web    den.internal.paraframes.org
              ├─ den-api    api.den.internal.paraframes.org
              ├─ gateway    ai.internal.paraframes.org
              └─ route      seyali-admin.internal.paraframes.org → 10.0.0.20:8787
```

Den accepts these names: it rejects only hosts that end in `.internal`, and these end in `.org`. The examples use `10.0.0.20` for the server; use its real private address.

## Before you start

- **Server:** Ubuntu 22.04 or 24.04, about 16 cores, 64 to 96 GB of RAM, 200 GB or more of SSD, root access, and the A100 40GB to itself.
- **From the server's admins:** no other workload on that GPU, and permission to run k3s, which takes ports 80, 443 and 6443 and adds firewall rules. If other teams share the machine, ask for a VM with the GPU passed through instead; anyone with root or Docker access on a shared host can read prompts and code stored there.
- **DNS:** control of the internal zone for `internal.paraframes.org`, and of the public `paraframes.org` zone for certificate checks.
- **Google Workspace:** a super admin, and `intern.paraframes.org` and `guest.paraframes.org` added as secondary domains.
- **A Den release version** (`DEN_VERSION` below): the newest `openwork-ee` chart release. Desktop builds and Den should come from the same period, so rebuild the desktop when you upgrade Den.
- **Generated values to keep in a password manager:** the vLLM key, the MySQL passwords, Den's secrets, and the console's first admin key.

## 1. Prepare the server

1. Install the NVIDIA driver, Docker Engine, and the NVIDIA Container Toolkit, then confirm Docker sees the GPU:

```bash
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

2. Find the allocated card's UUID. Pin by UUID, because device numbers can change after a reboot.

```bash
nvidia-smi -L
```

3. Install Helm 3, Node.js 24.24 or newer, pnpm 11, `git`, `sqlite3`, and `iptables-persistent`.
4. Create the data folders:

```bash
sudo mkdir -p /srv/models /srv/mysql /srv/seyali /srv/backups
sudo chmod 700 /srv/mysql /srv/seyali /srv/backups
```

## 2. Get the certificate

Get one certificate whose names are `*.internal.paraframes.org` and `api.den.internal.paraframes.org`. The wildcard covers one level only, so Den's API host needs its own entry.

Use a public certificate authority with the DNS challenge (for example Let's Encrypt with certbot and your DNS provider's plugin). The challenge is a TXT record in public DNS, so the servers stay private and no laptop needs a custom root certificate. If you use a company certificate authority instead, laptops, the `seyali` CLI and the console's Node.js must all trust it (`NODE_EXTRA_CA_CERTS` for Node.js).

Keep `fullchain.pem` and `privkey.pem` for step 7.

## 3. Create the DNS records

In internal DNS only, point these names at `10.0.0.20`:

```
den.internal.paraframes.org
api.den.internal.paraframes.org
ai.internal.paraframes.org
seyali-admin.internal.paraframes.org
gpu.internal.paraframes.org
db.internal.paraframes.org
```

The server itself must resolve them too, because Den's pods look up `gpu` and `db` through the server's resolver.

## 4. Start the model server

1. Download the model weights once into `/srv/models`, for example a 4-bit AWQ build of Qwen3-Coder-30B-A3B-Instruct. Pin the revision.
2. Generate the vLLM key and keep it: `openssl rand -hex 32`.
3. Start vLLM on the pinned GPU. `HF_HUB_OFFLINE=1` stops it from contacting Hugging Face, and `VLLM_NO_USAGE_STATS=1` with `DO_NOT_TRACK=1` stops the usage statistics vLLM sends to its maintainers by default.

```bash
docker run -d --name vllm --restart unless-stopped \
  --gpus '"device=GPU-<uuid from step 1>"' --ipc=host \
  -e VLLM_NO_USAGE_STATS=1 -e DO_NOT_TRACK=1 -e HF_HUB_OFFLINE=1 \
  -p 10.0.0.20:8000:8000 -v /srv/models:/models:ro \
  vllm/vllm-openai:<pinned version> \
  --model /models/qwen3-coder-30b-a3b-awq --served-model-name qwen3-coder \
  --max-model-len 65536 --gpu-memory-utilization 0.92 \
  --enable-auto-tool-choice --tool-call-parser qwen3_coder --enable-prefix-caching \
  --api-key "<vLLM key>"
```

4. Check it answers:

```bash
curl -fsS http://gpu.internal.paraframes.org:8000/v1/models -H "authorization: Bearer <vLLM key>"
```

Check your vLLM version's request logging option and leave prompt logging off.

## 5. Start MySQL

```bash
openssl rand -hex 24 | sudo tee /srv/mysql-root.txt >/dev/null && sudo chmod 600 /srv/mysql-root.txt
docker run -d --name den-mysql --restart unless-stopped \
  -p 10.0.0.20:3306:3306 -v /srv/mysql:/var/lib/mysql \
  -v /srv/mysql-root.txt:/run/secrets/mysql-root:ro -e MYSQL_ROOT_PASSWORD_FILE=/run/secrets/mysql-root \
  mysql:8.4 --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci
```

Then create Den's database and user, with a new password of its own:

```bash
docker exec -it den-mysql mysql -uroot -p
```

```sql
CREATE DATABASE openwork_den CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'openwork'@'%' IDENTIFIED BY '<Den database password>';
GRANT ALL PRIVILEGES ON openwork_den.* TO 'openwork'@'%';
```

## 6. Lock down the ports

Only HTTPS should be reachable from the network. vLLM, MySQL and the console's port are for k3s pods only (`10.42.0.0/16`). Docker-published ports skip `ufw`, so they need a `DOCKER-USER` rule.

```bash
sudo ufw default deny incoming
sudo ufw allow from <admin network> to any port 22 proto tcp
sudo ufw allow from <office and VPN ranges> to any port 443 proto tcp
sudo ufw allow from 10.42.0.0/16
sudo ufw allow from 10.43.0.0/16
sudo ufw enable
sudo iptables -I DOCKER-USER -p tcp -m multiport --dports 8000,3306 ! -s 10.42.0.0/16 -j DROP
sudo netfilter-persistent save
```

From a laptop, `curl -m 5 http://gpu.internal.paraframes.org:8000/v1/models` must now time out.

For outbound traffic, allow the server to reach only DNS, time servers, the container registries during installs and upgrades (`ghcr.io`, Docker Hub), and the vendor APIs you enable in the gateway (OpenAI, Vertex AI). Enforce that at your network firewall.

## 7. Install k3s

1. Install a pinned k3s release. It brings Traefik as the HTTPS entry point.

```bash
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=<pinned version> sh -s - --write-kubeconfig-mode 600
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
```

2. Keep laptops' real addresses visible to the console's IP allowlist, so Traefik does not replace them with the server's address. Save this as `/var/lib/rancher/k3s/server/manifests/traefik-config.yaml`:

```yaml
apiVersion: helm.cattle.io/v1
kind: HelmChartConfig
metadata:
  name: traefik
  namespace: kube-system
spec:
  valuesContent: |-
    service:
      spec:
        externalTrafficPolicy: Local
```

3. Create the two namespaces and load the certificate into each:

```bash
kubectl create namespace openwork-ee
kubectl create namespace seyali
for ns in openwork-ee seyali; do
  kubectl -n "$ns" create secret tls internal-paraframes-tls --cert=fullchain.pem --key=privkey.pem
done
```

## 8. Store Den's secrets

Den's encryption key must never change after the first start, so save this file in your password manager before you delete it.

```bash
umask 077
cat > den.env <<EOF
DATABASE_URL=mysql://openwork:<Den database password>@db.internal.paraframes.org:3306/openwork_den?sslaccept=accept
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
DEN_DB_ENCRYPTION_KEY=$(openssl rand -hex 32)
DEN_INITIAL_ADMIN_BOOTSTRAP_CODE=$(openssl rand -hex 16)
EOF
kubectl -n openwork-ee create secret generic den-secrets --from-env-file=den.env
```

`?sslaccept=accept` keeps the MySQL connection encrypted without mounting a certificate authority into Den.

## 9. Install Den and its AI Gateway

Save this as `values.seyali.yaml`. It holds no secrets, so keep it in version control.

```yaml
config:
  databaseMode: mysql
  tenancy:
    mode: single_org
    singleOrgName: ParaFrames
    singleOrgSlug: paraframes
    ownerEmails: you@paraframes.org
    allowPublicSignup: "false"
    requireEmailVerification: "false"
  public:
    webOrigin: https://den.internal.paraframes.org
    gatewayPublicBaseUrl: https://ai.internal.paraframes.org
    bootstrapAdminEmails: you@paraframes.org
  internal:
    gatewayProxyBaseUrl: http://openwork-ee-inference:8791
gateway:
  enabled: true
  env:
    GATEWAY_EGRESS_ALLOWED_ORIGINS: "http://gpu.internal.paraframes.org:8000"
denApi:
  env:
    GATEWAY_EGRESS_ALLOWED_ORIGINS: "http://gpu.internal.paraframes.org:8000"
secret:
  create: false
  existingSecret: den-secrets
ingress:
  enabled: true
  className: traefik
  web:
    host: den.internal.paraframes.org
  api:
    enabled: true
    host: api.den.internal.paraframes.org
  tls:
    - hosts: [den.internal.paraframes.org, api.den.internal.paraframes.org]
      secretName: internal-paraframes-tls
inference:
  ingress:
    enabled: true
    className: traefik
    host: ai.internal.paraframes.org
    tls:
      - hosts: [ai.internal.paraframes.org]
        secretName: internal-paraframes-tls
```

`GATEWAY_EGRESS_ALLOWED_ORIGINS` approves the one private model server. Den refuses every other private address. It must match exactly, port included, on both Den API and the gateway.

Render it first, then install. The first install pulls about 800 MB of images before the database migration runs, so give it 30 minutes.

```bash
helm template openwork-ee oci://ghcr.io/different-ai/charts/openwork-ee --version "$DEN_VERSION" \
  -n openwork-ee -f values.seyali.yaml > /dev/null
helm upgrade --install openwork-ee oci://ghcr.io/different-ai/charts/openwork-ee --version "$DEN_VERSION" \
  -n openwork-ee -f values.seyali.yaml --timeout 30m
kubectl -n openwork-ee get pods,svc
```

The gateway's Service must be named `openwork-ee-inference`. If `get svc` shows another name, put it in `config.internal.gatewayProxyBaseUrl` and run the upgrade again. If the first install fails, run the same `helm upgrade --install` command again.

Check Den answers:

```bash
curl -fsS https://den.internal.paraframes.org/api/health
```

## 10. Set up Den

1. Open `https://den.internal.paraframes.org/setup`, enter `you@paraframes.org` and the `DEN_INITIAL_ADMIN_BOOTSTRAP_CODE` from step 8, and create the first owner. The code works once.
2. **Organization settings:** set the allowed email domains to `paraframes.org`, `intern.paraframes.org` and `guest.paraframes.org`.
3. **Google sign-in.** In Google Cloud, create an OAuth client of type Web application, with the consent screen set to Internal, and these two redirect URIs:

```
https://den.internal.paraframes.org/api/auth/callback/google
https://seyali-admin.internal.paraframes.org/auth/callback
```

Add its ID and secret to Den's secret, then restart Den API:

```bash
kubectl -n openwork-ee patch secret den-secrets --type merge \
  -p '{"stringData":{"GOOGLE_CLIENT_ID":"<client id>","GOOGLE_CLIENT_SECRET":"<client secret>"}}'
kubectl -n openwork-ee rollout restart deployment
```

An Internal consent screen admits only accounts in your Workspace, which includes its secondary domains. If interns or guests are a separate Workspace, set the screen to External and rely on the domain lists.

4. **AI Gateway › Providers:** add a custom OpenAI-compatible provider named `ParaFrames A100` with base URL `http://gpu.internal.paraframes.org:8000/v1` and the vLLM key. Add OpenAI and Gemini (Vertex AI) if you use them. Grant models to people or groups.
5. **AI Gateway › Settings:** turn on member API keys.
6. **Engine:** turn on *Run every chat on OpenCode v2*.
7. Create a Workspace account for the console, such as `seyali-guard@paraframes.org`, sign in to Den with it once, and create a gateway API key for it (`ow_gw_…`). Den attributes all terminal usage to this account; the console keeps the per-person record.

## 11. Run the Seyali Admin Console

1. Install it from this repository at the commit you reviewed:

```bash
sudo useradd --system --home /srv/seyali --shell /usr/sbin/nologin seyali
sudo chown seyali: /srv/seyali
sudo git clone <this repository> /opt/seyali
cd /opt/seyali && sudo pnpm install --frozen-lockfile --filter "@openwork/seyali-admin..."
```

2. Create the first owner. It prints an admin key that expires in 7 days.

```bash
cd /opt/seyali/apps/seyali-admin
sudo -u seyali env SEYALI_ADMIN_DB=/srv/seyali/seyali-admin.db node bin/seyali-admin.ts bootstrap --owner you@paraframes.org
```

3. Save this as `/etc/systemd/system/seyali-admin.service`:

```ini
[Unit]
Description=Seyali Admin Console
After=network-online.target
Wants=network-online.target

[Service]
User=seyali
WorkingDirectory=/opt/seyali/apps/seyali-admin
Environment=SEYALI_ADMIN_DB=/srv/seyali/seyali-admin.db HOST=10.0.0.20 PORT=8787
ExecStart=/usr/bin/node bin/seyali-admin.ts serve
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/srv/seyali

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now seyali-admin
```

It listens on the server's private address so Traefik can reach it; step 6 keeps port 8787 closed to everything but k3s.

## 12. Route the console through Traefik

Save this as `seyali-admin-route.yaml` and apply it with `kubectl apply -f seyali-admin-route.yaml`:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: seyali-admin
  namespace: seyali
spec:
  ports:
    - name: http
      port: 8787
      targetPort: 8787
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: seyali-admin-host
  namespace: seyali
  labels:
    kubernetes.io/service-name: seyali-admin
addressType: IPv4
ports:
  - name: http
    port: 8787
    protocol: TCP
endpoints:
  - addresses: ["10.0.0.20"]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: seyali-admin
  namespace: seyali
spec:
  ingressClassName: traefik
  tls:
    - hosts: [seyali-admin.internal.paraframes.org]
      secretName: internal-paraframes-tls
  rules:
    - host: seyali-admin.internal.paraframes.org
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: seyali-admin
                port:
                  number: 8787
```

## 13. Set up the console

Open `https://seyali-admin.internal.paraframes.org`, choose **Use an admin API key**, and paste the key from step 11.

1. **Model endpoint:** base URL `https://ai.internal.paraframes.org/api/v1` and the console's gateway key from step 10. To give terminal users only the local model, use `http://gpu.internal.paraframes.org:8000/v1` and the vLLM key instead.
2. **Security › Single sign-on:** issuer `https://accounts.google.com`, the OAuth client from step 10, and Console URL `https://seyali-admin.internal.paraframes.org`.
3. **Security › Domains and accounts:** list `paraframes.org`, `intern.paraframes.org` and `guest.paraframes.org`, and keep **Only Google Workspace accounts** on.
4. **Security › Network and sessions:** set **Proxies in front of the console** to `1` (Traefik), and add office and VPN ranges to the IP allowlist if you want one.
5. Sign out, sign back in with Google, and stop using the admin key.
6. **Agent & models** and **Spend:** set the organization's rules, default model, and caps.

## 14. Build and hand out Seyali

The build defaults already allow only `*.internal.paraframes.org` and use `https://ai.internal.paraframes.org` as the gateway (`Makefile`). Build on a machine with internet access, as `SETUP_SEYALI_AGENT.md` section 3 describes:

```bash
make cli-all SEYALI_VERSION=0.1.0
make desktop SEYALI_VERSION=0.1.0
```

**Desktop users.** Install Seyali Agent through MDM, and write `desktop-bootstrap.json` so the first launch points at your Den. The app reads it from `~/.config/openwork/` on macOS and Linux, and `%LOCALAPPDATA%\openwork\` on Windows:

```json
{
  "baseUrl": "https://den.internal.paraframes.org",
  "requireSignin": true,
  "brandAppName": "Seyali Agent",
  "writtenAt": "2027-01-01T00:00:00.000Z"
}
```

People then sign in with Google, and Den gives the app a gateway credential.

**Terminal users.** Install `seyali` on their PATH. Each person signs in to the console, creates a key under **My CLI keys**, and sets:

```bash
export PARAFRAMES_MODEL_BASE_URL=https://seyali-admin.internal.paraframes.org/v1
export PARAFRAMES_MODEL_API_KEY=sey_...
```

## 15. Check it end to end

1. `seyali models` lists the models the console allows that person, and `seyali run "say hello"` answers.
2. The console's **Overview** shows that request, and **Data & compliance** shows its transcript unless zero data retention is on.
3. A desktop user signs in at first launch and gets an answer from `ParaFrames A100`.
4. Den's AI Gateway shows the desktop request; the console shows the terminal one.
5. Sign-in as `someone@gmail.com` fails in both Den and the console.
6. From a laptop, ports 8000, 3306 and 8787 time out; only 443 answers.
7. **Members › Sign out everywhere** for a test account stops its `seyali` immediately.

## 16. Run it

- **Backups, nightly:** MySQL with `docker exec den-mysql mysqldump --single-transaction -uroot -p"$(sudo cat /srv/mysql-root.txt)" openwork_den`, and the console with `sqlite3 /srv/seyali/seyali-admin.db ".backup /srv/backups/seyali-admin.db"`. Copy both off the server, and keep `den.env` with them: the database is unreadable without `DEN_DB_ENCRYPTION_KEY`. Model weights can be downloaded again.
- **Certificate renewal:** after each renewal, replace the secret in both namespaces:

```bash
for ns in openwork-ee seyali; do
  kubectl -n "$ns" create secret tls internal-paraframes-tls --cert=fullchain.pem --key=privkey.pem \
    --dry-run=client -o yaml | kubectl apply -f -
done
```

- **Upgrading Den:** run the same `helm upgrade --install` with the new `--version` and `--reset-values -f values.seyali.yaml`, after a backup. Rebuild the desktop app from a matching commit.
- **Upgrading the console:** `git pull` in `/opt/seyali`, run the `pnpm install` from step 11 again, then `sudo systemctl restart seyali-admin`.
- **Upgrading vLLM or the model:** change the pinned image or model folder and recreate the container. Den and the console need no change unless the served model name changes.
- **Capacity:** one A100 40GB serves about 4 to 8 people working at once. Route heavier work to OpenAI or Gemini through the gateway, and use the console's spend caps.
