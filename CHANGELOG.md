# Changelog

All notable changes to `@arsel.sa/web-sdk`. Format follows [Keep a Changelog](https://keepachangelog.com/),
versioning follows [Semantic Versioning](https://semver.org/).

Breaking changes to the public surface wait for a major release, and are listed here explicitly.

## [Unreleased]

### Breaking changes

No public function changed, so existing code builds as it is. These change what a call does. The backend
stays compatible with every released SDK version, so nobody has to update.

- **`identify()` with a different `externalId` now does a `reset()` first,** which gives a new anonymous ID
  and drops the stored email and phone number.
  It also ends the open session, so the next return to the page starts a new one and can trigger "app
  open" messages.
  *What to do:* pass the email and phone number again if they still apply, and do not keep the anonymous
  ID across logins.
- **An in-app message on screen closes when the person changes.** No dismissal is reported for it.
  *What to do:* nothing, unless you call `reset()` or `identify()` while a message you need is open.
- **After a logout, in-app messages and the chat wait until the server confirms it.** Without a connection
  neither shows until the network is back.
  *What to do:* nothing, unless your page expects one of them right after `reset()`. Do not rely on that.
- **`reset()` and `identify()` resolve once the change is stored in the browser,** not when the server has it.
  A logout that is still queued when the last tab closes is sent on the next visit.
  *What to do:* you can await them before leaving the page. Do not read them as the server's confirmation.
- **An `optOut()` that failed is sent later,** when the network is back or on the next page load. It answers
  `false` as before.
  *What to do:* call `promptForPush()` if the user changes their mind. An accepted prompt takes back an
  opt-out that was not sent yet.
- **`flushNow()` can return with events still queued,** when another tab holds the queue for more than ten
  seconds.
  *What to do:* treat it as an attempt. The events go out once that tab is done.
- **The installation ID can change,** when the browser lost its device secret and registers again.
  *What to do:* read it from `diagnostics()` when you need it instead of storing it for good.
- **A blank `externalId` counts as not given.** It used to be stored.
  *What to do:* call `reset()` to log somebody out, not `identify()` with an empty ID.

### Added

- **Website chat.** The chat widget an organization switches on under Chat → Widget in the
  dashboard: a launcher and a window in the organization's colour and language (Arabic and
  English, right to left where the page is), the thread with live replies over server-sent
  events (polling where a stream cannot open), the outside-hours notice and the offline form,
  and the "Powered by Arsel" line the plan decides. On by default, `chat: false` keeps it off a
  page, `chat: { zIndex }` tunes the layer, and `openChat()` / `closeChat()` drive it from the
  site's own controls (`openChat()` waits for the widget to load, so it works right after
  `init()`). The widget registers the browser on the visitor's first message, unless in-app
  messaging already did on page load, and the thread follows the contact once the visitor
  identifies. One small config request per page view, cached for five minutes, is the whole cost
  on a site without the widget. When the organization is out of conversations (`409
  quota_exceeded`) the line is dropped, the outside-hours text shows and the form asks for an
  address.
- **Chat scenarios in the widget.** What the scenarios built under Chat → Scenarios send: welcome
  buttons under the welcome line, a question's quick replies under its line (a tap sends the
  answer with its key and the line it answers; typing works too), link buttons and clickable URLs
  (new tab, `rel="noopener noreferrer"`), and the contact form a scenario asks for, shown inline
  with the fields it wants and a *Skip* that lets the scenario move on. Lines a scenario writes
  carry the bot name set in the dashboard, or "Assistant", and each appears after a short typing
  pause. Every line the visitor sends carries how long they had been on the page, for the
  scenarios' targeting. Without a live stream the widget fetches the thread every second and a
  half for fifteen seconds after each send, so an answer does not wait for the ten-second poll.
- **The team's inbox, felt in the widget.** Dots under a teammate's first name while they write,
  and "Seen" under the visitor's last line a teammate read; the team sees the visitor typing (a
  signal at most every three seconds, never the text) and how far they read. Files, where the
  organization allows them: a paperclip sends an image or a PDF up to 10 MB, images show in the
  thread and a PDF as a link, and an image whose hour-long link ran out asks for a fresh one; a
  file the widget refuses says why. A resolved conversation asks for a rating, five faces and an
  optional comment. Proactive messages set in the dashboard: after some seconds on the page or on
  exit intent, on pages whose address contains a text, by the team's availability, as a teaser the
  visitor can dismiss or the window opened on it, at most once a day, week or month per browser,
  all judged in the browser from the cached config; the visitor's answer makes it the
  conversation's first line for the team.
- **Proactive message figures, and file checks in the widget.** The widget reports when a
  proactive message shows and when a visitor opens its teaser (`POST …/chat/proactive`,
  checked by origin like the config, with the browser's installation id when it has one), so
  the Widget page can show how each message did; the server counts the replies itself. Reports
  are fire and forget: an API without the route drops them and the widget carries on. A teaser
  no longer fires on a page where the visitor already opened the window, so a show is only
  counted when someone could see it. Where the organization scans files for malware, a file
  shows "Checking the file…" until it is cleared and "Removed: it may be harmful" if it is not,
  in English and Arabic, and the thread swaps it in place when the verdict arrives
  (`attachment_updated` on the stream).

### Fixed

- **A refused stream ticket kept the widget asking for one every two seconds.** It never counted
  as a failure, so the widget never fell back to polling. It now counts like a dropped stream:
  after three the widget polls every ten seconds.
- **The stream stayed open after the page was left.** It now closes on `pagehide`, and opens again
  when the browser brings the page back from its back-forward cache.
- **A light widget colour made the widget hard to read.** The header, the visitor's lines and the
  buttons always wrote white on the organization's colour, so a lime or yellow left them nearly
  blank. They now take the widget's near-black when it reads better, and links, quick replies,
  file links and focus rings use the colour darkened until it reaches 4.5:1 on white (WCAG AA).
- **A logout could leave the previous person's messages behind.** Made offline, `reset()` never
  reached the server, so the browser kept getting their pushes, in-app messages and chat. An answer
  already on its way at logout was kept, and a delayed in-app message still appeared. `reset()` now
  clears everything stored before it uses the network, and is finished on the next page load or when the
  network is back. Other open tabs drop them too: at once, or when next looked at in a browser without
  `BroadcastChannel`.
- **`identify()` as somebody else kept the previous person's details.** Without a `reset()` in
  between, their email and phone number were sent with the new `externalId` and the browser stayed on
  their contact. Calls now apply in the order they are made, so `identify()` or `reset()` followed by
  `track()` needs no `await` in between.
- **A browser whose first registration answer was lost never got in-app messages or chat.** The
  server issues the device secret once. The browser now registers as a new installation when it has
  none.
- **An event could be counted twice when the page was left during its request.** The next page now repeats
  that request with the same events and key, so the server recognises it.
- **Two open tabs could send the same event twice.** Tabs now take turns delivering the queue,
  also where the browser has no Web Locks, refuses them or never frees one, and a request that gets no
  answer in 30 seconds is given up and tried again.
- **A logout or an opt-out could be undone by a request still on its way.** A push registration for the
  last person could land after the logout, and an `optOut()` made while the browser was being subscribed
  answered `false` and left it subscribed. The SDK now sends these one after the other, across tabs too,
  so the last call counts.
- **An opt-out could be lost when it failed or the page closed.** `optOut()` is now stored before it is sent.
- **A large batch of events could block the queue for good.** Browsers refuse `keepalive` requests of more
  than 64 KiB in all. Such a batch is now sent as a normal request, so it can be cut off when the page
  closes, and then goes out on the next one.
- **A logout that failed once waited until the tab was looked at again.** It is now tried again after 5
  seconds, then ever more slowly, up to 7.5 minutes apart.
- **A logout in another tab could leave this one without in-app messages** until it was looked at again.
- **A browser with push that lost its device secret stayed on the last person after a logout,** and
  could not opt out. Both now register it again first.
- **`screen()` skipped two checks `track()` makes.** Before `init()` it went ahead of the install
  event, which was then never sent; after a refused `init()` it stored events that could not be
  delivered.

## [1.3.1] — 2026-11-04

If you copied `arsel-sw.js` into your web root, copy it again: updating the package does not
refresh a copied file.

### Fixed

- **A logged-out browser kept receiving the previous user's pushes.** `reset()` rotated the
  anonymous id but never told the backend, so the subscription stayed bound to the contact who
  logged out: their transactional and automation pushes, and their in-app messages, kept reaching
  whoever used the browser next. `reset()` now re-registers a registered browser under the new
  anonymous id, which moves the subscription to it. A push-subscribed browser re-sends its existing
  subscription, so its permission state is unchanged; nothing is unsubscribed.
- **`importScripts('/arsel-sw.js')` could break the host's service worker.** Its top-level names
  (`SDK_VERSION`, `WIRE`, `openDb`, …) shared the host worker's global scope, so a host declaring
  the same name with `const` hit a `SyntaxError` and the whole worker failed to install. The file now
  keeps everything inside one function scope.
- **Tapping the host's own notifications was handled as an Arsel tap.** Merged into a host worker,
  `notificationclick` closed every notification, reported an `opened` engagement and navigated to
  `/`. It now returns early for notifications that aren't Arsel's.
- **Bundlers dropped `@arsel.sa/web-sdk/sw`.** `"sideEffects": false` let a bundler tree-shake the
  import to nothing; the service worker file is now declared as having side effects.

## [1.3.0] — 2026-09-08

### Added

- **Two in-app layouts: `HALF_INTERSTITIAL` and `ALERT`.** The first anchors the panel to
  the lower half so the app stays partly visible; the second is the compact, centred,
  text-only alert shape. Both behave as dialogs — backdrop, `role="dialog"`, focus trap —
  and `ALERT` never renders an image even when the campaign carries one.

- **Form and rating messages.** The `FORM` and `RATING` layouts render inputs — text,
  email, tel, dropdown, radio, checkbox and a star/NPS rating — and report the answers
  on a new `submitted` beacon. A required field that is empty blocks submission and
  focuses itself rather than sending a partial answer.

  Answers are keyed by `fieldId`. The bundle deliberately does not carry the destination
  property, so the SDK cannot name where an answer lands; the API resolves each id
  against the campaign it stored.

- **Custom HTML messages.** The `CUSTOM_HTML` layout renders markup written in the dashboard
  instead of a headline, body and buttons. It draws into an iframe with `sandbox="allow-scripts"`
  and **no** `allow-same-origin` — a null origin, so the creative cannot reach the host page's
  DOM, cookies or storage, and cannot navigate the page around it. `allow-top-navigation`,
  `allow-popups`, `allow-modals` and `allow-forms` are all withheld.

  JavaScript is off unless the author explicitly enabled it, in which case `allow-scripts` is
  dropped too and the frame is inert markup.

  With script on, the creative talks to the SDK over `postMessage` — `arsel:dismiss`,
  `arsel:track`, `arsel:button`, `arsel:submit` and `arsel:resize`. Every message is checked
  against the frame's own window, so nothing else on the page can forge one; a button is named
  by id and resolved against the campaign's own buttons, so markup can ask for an action the
  author defined but can never invent a destination. Submissions are bounded and heights are
  clamped to 90% of the viewport.

  The same three lines work on web, iOS and Android — the mobile SDKs inject a shim that
  forwards exactly these posts. See `docs/custom-html-messages.md`.

- **`arsel:track` from a custom-HTML creative carries properties.** `{ type: 'arsel:track',
  event: 'wheel_spun', properties: { prize: 'free_shipping' } }` records the event with those
  properties, through the same `track()` the host page uses. Keys and values are bounded, and
  a value that is not a string, finite number or boolean is dropped rather than serialised —
  the API types properties as primitives, and JSON-encoding an object would put a string where
  every segment reading it expects a number. A malformed property never costs you the event.

  Every layout above is withheld by the API from any web build below 1.3.0, so an older SDK is
  never offered a layout it cannot draw and nothing has to be released in lockstep.

### Fixed

- **The events drain now backs off.** It had no backoff at all: a failed drain simply returned, and
  the next `track()` re-fired it immediately, so a rate-limited or unavailable backend was retried at
  whatever rate the host app called `track()`. Retries are now paced by an exponential curve (5s,
  doubling, capped at 5 minutes) with up to 50% jitter, and the page honours `Retry-After` as a
  floor. A delivered batch clears the gate.

- **`Retry-After` is read.** `transport` parses it (delta-seconds or HTTP-date) and the drain uses it
  as a lower bound on the wait — jittered on top, because every device throttled inside one window
  receives the same value and would otherwise return in lockstep.

- **`InAppLayout` had drifted from what the SDK actually renders.** The exported type still
  listed the original three layouts while four more were renderable at runtime, so every
  `layout === 'ALERT'`-style comparison elsewhere checked against a union with no such member
  and was silently dead code. The type is now derived from the runtime allowlist, which makes
  the two impossible to separate again.

- **In-app button destinations can no longer carry an executing scheme.** A button whose
  `value` was `javascript:`, `data:`, `vbscript:`, `file:` or `blob:` was assigned straight to
  an `<a href>` and, for `DEEP_LINK`, handed to `location.assign` — either of which executes it
  in the host page's origin. Both sinks now parse the destination and refuse those schemes; a
  `URL` button with an unusable destination renders as a plain button rather than a link. The
  API validates the same set on write, so this is the second line for bundles authored earlier.

  Written for 1.1.1, which was never tagged or published — the fix reaches npm here.

## [1.2.0] — 2026-09-02

### Changed

- **`screen()` now emits `arsel.screen_view`, not `arsel.screen`.** The Android and
  iOS SDKs have always used `screen_view`, and the split meant a segment or in-app
  rule keyed on one name silently never matched the other platform. Renamed here
  rather than on mobile because two of the three SDKs already agreed, and because
  `screen()` only shipped in 1.1.0 — the exposure is ten days wide. If you built a
  segment or automation on `arsel.screen`, repoint it at `arsel.screen_view`.

### Added

- **`arsel.app_installed`.** Emitted once per browser profile, on the first `init()` the SDK ever
  runs there, ahead of the first `arsel.session_start`. Carries `sdk_version` and `platform`. A
  browser has no install step, so this means "the first time we saw this device" — clearing site
  data or opening a private window resets the store and re-fires it, and web install counts run
  high by exactly that much.

  **Browsers that already used an older version get no install event.** They are seeded silently on
  their first load after the upgrade: emitting would have reported the whole existing audience as
  installs on the day you shipped. Install-based segments start empty and fill forward.

## [1.1.0] — 2026-08-23

### Added

- **In-app messaging.** Messages authored in Arsel now render in the page, with no notification
  permission and no prompt of any kind. The server resolves audience, consent, campaign window,
  grants and lifetime caps into a per-device bundle; the SDK evaluates the trigger and the
  session-scoped caps locally, so drawing a message costs no network round-trip. Four layouts —
  `MODAL`, `BANNER_TOP`, `BANNER_BOTTOM`, `IMAGE_ONLY` — rendered into a closed shadow root with
  a constructed stylesheet (falling back to `<style>`), text set with `textContent` only, and
  colours applied through CSSOM so a strict `style-src` cannot strip them.
- **`screen(name, properties?)`.** Records a screen or page view. One request, two consumers: the
  event reaches segments and automations exactly as `track()` would, and it is the trigger source
  for `SCREEN_VIEW` in-app messages.
- **`suppressInAppMessages(boolean)`.** Holds messages back for the moments a host app knows are
  wrong — a checkout step, a video playing full-screen.
- **`inApp` config option.** `true` by default; pass `false` to disable, or `{ zIndex, closeLabel }`
  to tune the layer. The default `zIndex` sits below the maximum so a host site's own top-most
  modal still wins.
- **Device registration without a push subscription.** `init()` now registers the browser so the
  bundle fetch can authenticate. It shows no prompt, creates no subscription, and never touches the
  service worker — gating in-app behind `promptForPush()` would have restricted the channel to the
  minority who accept notifications.
- **Accessibility.** Modals get `role="dialog"`, `aria-modal`, a focus trap reading `root.activeElement`
  (a closed root makes `document.activeElement` resolve to the host), focus capture and restore, and
  `Escape` to dismiss. Banners get `role="status"` with `aria-live="polite"` and never steal focus.
  Direction is read from the host page, not assumed.
- **`arsel_iam_sync` service-worker handling.** A reserved silent push refreshes the bundle and
  renders nothing. Ships inert — nothing emits it yet — so refresh is driven by `init()`, tab
  visibility and the bundle's own TTL.
- Diagnostics gain `inAppMessages`, `inAppBundleVersion`, `inAppFetchedAtMs` and
  `pendingInAppBeacons`.
- **`diagnostics().configError`.** Reports why initialization was refused, readable before
  initialization — which is precisely the state it describes.

### Changed

- **`getJson()` returns the full `{ result, code, body }` envelope**, matching `post()`. The bundle
  fetch has to branch on `304` *before* `classify()` sees it — `classify` maps 304 to `permanent`,
  which would discard the cache on every successful revalidation.
- **The store's queue helpers take a leading queue name.** In-app beacons live in their own object
  store: the events drain stops at the first retryable failure to preserve history order, so a
  single stuck beacon sharing that queue would wedge the entire analytics pipeline behind it.
- IndexedDB schema version 1 → 2, adding the beacon store. The upgrade is guarded by store name, so
  a browser installed at v1 gains only what it is missing.
- The service worker now closes its database handle after reading. It opens without a version, and
  a connection left open makes the page's upgrade fire `blocked` and hang until the worker is
  terminated.
- **`init()` no longer rejects on invalid configuration.** It is routinely called un-awaited, so the
  rejection reached the page as an unhandled rejection the host could not catch — and an analytics
  SDK must not break a page over its own misconfiguration. It logs, declines to start, and the
  collecting calls then genuinely no-op: a refused SDK that still queued would grow IndexedDB
  behind a flush that can never succeed. All three Arsel SDKs now behave identically here.
- The four configuration rules match the Android and iOS SDKs exactly, including the `pub_` prefix
  check — the one that catches a secret API key pasted into page-readable source.

### Fixed

- **An unreachable push service no longer escapes `init()`.** `pushManager.subscribe()` rejects
  whenever the browser cannot reach its push service — a firewalled network, a captive portal,
  private browsing, a Chromium build without push support. None are the caller's mistake and none
  are feature-detectable. Both call sites now resolve to `null` like every other failure here.
- **`init()` no longer leaks an unhandled rejection from its background work.** It kicks off the
  stranded-events flush and the push reconcile fire-and-forget, and neither carried a catch — so
  anything they threw (a queue row that will not parse, an IndexedDB failure) surfaced on the host
  page as a rejection it could not intercept. The same failure mode `init()` itself was hardened
  against in this release, through a different door. Both now match the catch every other
  fire-and-forget call site here already used.
- **A revoked device no longer reports as subscribed.** A durable opt-out answers the register call
  with `200` and deliberately leaves the row `REVOKED`; reading only the HTTP status, `subscribe()`
  returned `true`, and `isSubscribed()` asked the browser, which keeps its `PushSubscription`
  across an opt-out. So `promptForPush()` reported success and an app would show "notifications on"
  to someone who can never receive another push. The backend's status is now persisted and
  consulted as `subscriptionStatus`, matching the Android SDK.

### Requires

- Backend support for the in-app endpoints, CORS on `/api/v1/orgs/*/in-app/*`, `If-None-Match` in
  the client-API allowed headers, and the org's `allowedOrigins` containing the customer's origin —
  an empty allowlist matches nothing and rejects every visitor.

## [1.0.0] — 2026-08-17

### Added

- **Events channel.** `track(name, properties)` with a durable IndexedDB queue: events are persisted
  before they are sent, drain oldest-first in batches of up to 50 per request, stop at the first
  retryable failure so history is never reordered, and discard permanent failures rather than
  wedging the queue behind them — logging the response body when a drop carried identifiers.
  Retries dedupe via persisted per-event idempotency keys and an `Idempotency-Key` request header.
  Drains also trigger on `online` and on the tab becoming visible. Event properties pass through as
  arbitrary nested JSON (`Date` → ISO string, non-JSON values dropped, 64 KB cap). `track()` calls
  made before `init()` are buffered (up to 100) and enqueued, in order, when `init()` runs.
- **Identity.** `identify({ externalId, email, phoneNumber })` and `reset()`. `reset()` rotates the
  anonymous id so a shared computer does not hand the next person the previous one's history.
  `phoneNumber` is validated as E.164 and `email` for shape at the door — invalid values are
  rejected with a console error instead of stored, so one bad identifier cannot poison every
  subsequent event.
- **`optOut()`** — durable, server-side, non-resurrectable push opt-out for this browser, distinct
  from `reset()`, which never touches push.
- **Sessions.** `arsel.session_start` / `arsel.session_end` from visibility transitions, with the
  industry-standard 30-minute background gap and no timers. The end event is emitted on the next
  visit, backdated to when the page actually went away. Sessions only open for pages actually seen —
  background tabs and prerendered pages wait for their first visible transition.
- **Web push.** `promptForPush()`, opt-in service-worker registration (`serviceWorkerPath`, or
  `serviceWorker: 'external'` for PWAs whose own worker imports arsel-sw.js — the SDK never
  clobbers an existing worker), subscription registration carrying the `anonymousId` that binds the
  subscription to the contact, and engagements (`delivered`, `displayed`, `suppressed`,
  `opened`, `clicked`, `dismissed`) — exactly one per tap, with the post-tap programmatic close
  never double-reported as a dismissal, and the `delivered` engagement raced against a short budget so
  it can never delay display. Worker readiness is verified with bounded, actionable failures before
  the permission prompt, never via a `.ready` that can hang forever.
- **Silent VAPID reconciliation** on `init()`: a browser subscribed under a rotated keypair
  re-subscribes without prompting, instead of going quietly unreachable.
- **`pushsubscriptionchange` handling** in the service worker, for browser-initiated endpoint
  rotation.
- `diagnostics()` — a support-ticket-safe snapshot containing no keys and no device secret.
- `flushNow()`, `getAnonymousId()`, `debug` mode.
- Every request carries `X-Arsel-SDK: web/<version>`.
- `baseUrl` may be plain `http://` for `localhost`/`127.0.0.1`, for local backends.
- ESM + UMD builds. The UMD build exposes named exports on `window.Arsel`.

### Notes

- The events API never depends on push. `track()` and `identify()` work with notifications denied,
  blocked, or never requested.
- The publishable `pub_…` client key is page-readable by design. Origin allowlisting bounds the
  residual risk. A secret API key must never appear in page source.
