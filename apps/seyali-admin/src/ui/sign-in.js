import {
  browserPopupRedirectResolver,
  browserSessionPersistence,
  deleteUser,
  GoogleAuthProvider,
  initializeApp,
  initializeAuth,
  isSignInWithEmailLink,
  OAuthProvider,
  sendSignInLinkToEmail,
  signInWithEmailLink,
  signInWithPopup,
  signOut,
} from "/account/ui/firebase-auth.js"

const EMAIL_STORAGE = "seyali-sign-in-email"
const root = document.getElementById("root")
const config = document.body.dataset
const returnTo = config.returnTo || "/"
const firebase = initializeApp({ apiKey: config.apiKey, authDomain: config.authDomain, projectId: config.projectId })
const auth = initializeAuth(firebase, { persistence: browserSessionPersistence, popupRedirectResolver: browserPopupRedirectResolver })

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
    else node.setAttribute(key, value === true ? "" : String(value))
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  return node
}

function show(...children) {
  root.replaceChildren(el("h1", { class: "brand-title" }, el("img", { src: "/ui/logo.svg", alt: "", class: "brand-mark" }), "Sign in to Seyali"), ...children.filter((child) => child !== null && child !== undefined))
}

function problem(message) {
  return el("p", { class: "notice", role: "alert" }, message)
}

async function call(method, path, body) {
  const response = await fetch(path, { method, credentials: "same-origin", headers: { "content-type": "application/json", "x-seyali-csrf": "1" }, body: body === undefined ? undefined : JSON.stringify(body) })
  const data = response.status === 204 ? null : await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data?.error ?? `The console answered ${response.status}`)
  return data
}

function readableFirebaseError(error) {
  const code = String(error?.code ?? "")
  if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return "The sign-in window was closed before you finished."
  if (code === "auth/popup-blocked") return "Your browser blocked the sign-in window. Allow pop-ups for this site and try again."
  if (code === "auth/invalid-email") return "That is not an email address."
  if (code === "auth/invalid-action-code" || code === "auth/expired-action-code") return "This sign-in link has expired or was already used. Ask for a new one."
  if (code === "auth/account-exists-with-different-credential") return "You signed up with another method before. Use that one."
  return error?.message ?? "Sign-in failed."
}

async function finish(user) {
  const idToken = await user.getIdToken(true)
  const account = await call("POST", "/account/api/session", { idToken, returnTo })
  if (account.staff) {
    await signOut(auth).catch(() => undefined)
    location.assign(account.redirect)
    return
  }
  await chooser(account)
}

async function enter(orgId) {
  const { redirect } = await call("POST", "/account/api/enter", { orgId, returnTo })
  location.assign(redirect)
}

async function chooser(account, message) {
  const active = account.organizations.filter((org) => org.status === "active")
  if (!message && active.length === 1 && account.organizations.length === 1 && returnTo !== "/") return enter(active[0].id)
  const teamName = el("input", { placeholder: "Company or team name", maxlength: 120 })
  const confirmEmail = el("input", { type: "email", placeholder: account.user.email, autocomplete: "off" })
  const act = (work) => async () => {
    try {
      await work()
    } catch (error) {
      await chooser(await call("GET", "/account/api/me").catch(() => account), error.message)
    }
  }
  show(
    el("p", {}, `Signed in as ${account.user.email}.`),
    message ? problem(message) : null,
    account.organizations.length
      ? el("div", {}, el("h2", {}, "Your organizations"),
          account.organizations.map((org) => el("div", { class: "row" },
            el("button", { class: "primary", disabled: org.status !== "active", onclick: act(() => enter(org.id)) }, `Open ${org.name}`),
            el("span", { class: "muted" }, `${org.kind === "personal" ? "Personal" : "Team"}, ${org.planLabel}, ${org.role}`),
            org.status !== "active" ? el("span", { class: "muted" }, org.statusReason ? `Suspended: ${org.statusReason}` : "Suspended") : null,
          )))
      : el("p", { class: "muted" }, "You are not in an organization yet. Start one, or ask your company's Seyali owner to invite this address."),
    el("h2", {}, "Start an organization"),
    account.canCreatePersonal ? el("div", { class: "row" }, el("button", { onclick: act(async () => chooser(await call("POST", "/account/api/organizations", { kind: "personal" }))) }, "Create a personal workspace")) : null,
    el("div", { class: "row" }, teamName, el("button", { onclick: act(async () => chooser(await call("POST", "/account/api/organizations", { kind: "team", name: teamName.value }))) }, "Create a team organization")),
    el("p", { class: "muted" }, "A personal workspace starts on the Free plan, and a team organization on the Team plan."),
    el("p", {}, el("a", { href: "/account/api/export", download: "seyali-account.json" }, "Download my data")),
    el("details", {}, el("summary", { class: "muted" }, "Delete my account"),
      el("p", { class: "muted" }, "Your personal workspace and any organization where you are the only person are deleted. You leave the others. Everything is purged after 30 days. Type your email address to confirm."),
      el("div", { class: "row" }, confirmEmail, el("button", { class: "danger", onclick: act(async () => {
        await call("POST", "/account/api/delete-account", { confirm: confirmEmail.value })
        if (auth.currentUser) await deleteUser(auth.currentUser).catch(() => undefined)
        show(el("p", {}, "Your account is deleted. Its data is purged in 30 days."))
      }) }, "Delete my account"))),
    el("p", {}, el("a", { href: "#", onclick: async (event) => { event.preventDefault(); await call("POST", "/account/api/sign-out"); await signOut(auth); await start() } }, "Sign out")),
  )
}

function methods(message) {
  const email = el("input", { type: "email", placeholder: "you@company.example", autocomplete: "email", value: localStorage.getItem(EMAIL_STORAGE) ?? "" })
  const busy = (work) => async () => {
    try {
      await work()
    } catch (error) {
      methods(readableFirebaseError(error))
    }
  }
  show(
    message ? problem(message) : null,
    el("p", { class: "muted" }, "Seyali never asks for a password. Sign in with a link sent to your email, or with Google or Apple."),
    el("div", { class: "row" }, email, el("button", { class: "primary", onclick: busy(async () => {
      const address = email.value.trim()
      const url = `${location.origin}/account/sign-in?${new URLSearchParams({ return_to: returnTo })}`
      await sendSignInLinkToEmail(auth, address, { url, handleCodeInApp: true })
      localStorage.setItem(EMAIL_STORAGE, address)
      show(el("p", {}, `We sent a sign-in link to ${address}. Open it in any browser; it works once. If you are signing in to the Seyali app, the page it opens shows a code to paste into the app.`), el("p", {}, el("a", { href: "#", onclick: (event) => { event.preventDefault(); methods() } }, "Use another address")))
    }) }, "Email me a sign-in link")),
    el("div", { class: "row" },
      el("button", { onclick: busy(async () => finish((await signInWithPopup(auth, new GoogleAuthProvider())).user)) }, "Continue with Google"),
      el("button", { onclick: busy(async () => {
        const apple = new OAuthProvider("apple.com")
        apple.addScope("email")
        await finish((await signInWithPopup(auth, apple)).user)
      }) }, "Continue with Apple"),
    ),
  )
}

async function start() {
  if (isSignInWithEmailLink(auth, location.href)) {
    const stored = localStorage.getItem(EMAIL_STORAGE)
    const confirm = el("input", { type: "email", placeholder: "you@company.example", value: stored ?? "" })
    const complete = async (address) => {
      try {
        const result = await signInWithEmailLink(auth, address, location.href)
        localStorage.removeItem(EMAIL_STORAGE)
        history.replaceState(null, "", `/account/sign-in?${new URLSearchParams({ return_to: returnTo })}`)
        await finish(result.user)
      } catch (error) {
        methods(readableFirebaseError(error))
      }
    }
    if (stored) return complete(stored)
    return show(el("p", {}, "Confirm the email address this link was sent to."), el("div", { class: "row" }, confirm, el("button", { class: "primary", onclick: () => complete(confirm.value.trim()) }, "Continue")))
  }
  const existing = await call("GET", "/account/api/me").catch(() => null)
  if (existing) return chooser(existing)
  methods()
}

void start()
