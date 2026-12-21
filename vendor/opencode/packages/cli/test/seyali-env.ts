// seyali compiles in the hosts models may use and the one gateway integration (packages/util/src/paraframes-hosts.ts).
// Source runs read them from the environment instead. Tests and the processes they spawn use these.
process.env.SEYALI_GATEWAY_ORIGIN ??= "https://example.com"
process.env.SEYALI_MODEL_HOSTS ??= "example.com,*.example.com,localhost,127.0.0.1"
