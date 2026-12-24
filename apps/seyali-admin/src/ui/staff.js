const config = document.body.dataset
const status = document.getElementById("status")
const retry = document.getElementById("retry")
const anyway = document.getElementById("anyway")
const CHECK_MS = 4000

async function reachable() {
  try {
    const response = await fetch(config.health, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(CHECK_MS) })
    return response.ok
  } catch {
    return false
  }
}

async function check() {
  retry.hidden = true
  anyway.hidden = true
  status.textContent = `You're signing in as ${config.org} staff. Checking that you can reach the ${config.org} console.`
  if (await reachable()) {
    status.textContent = `Taking you to the ${config.org} console.`
    location.replace(config.target)
    return
  }
  status.textContent = `You're signing in as ${config.org} staff. Connect to Tailscale, then try again.`
  retry.hidden = false
  anyway.hidden = false
  retry.focus()
}

retry.addEventListener("click", () => void check())
void check()
