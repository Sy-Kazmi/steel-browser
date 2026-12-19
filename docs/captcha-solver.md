# CAPTCHA solver (self-hosted vision model)

This fork adds a CAPTCHA solver to the API. It looks at the CAPTCHA on the session's
current page, asks a vision language model what to do, and clicks or types the answer.
The model runs on your own hardware through any OpenAI-compatible endpoint, so no
CAPTCHA images are sent to a third-party solving service.

## What it can and cannot solve

| CAPTCHA | Supported | How |
|---|---|---|
| Text in an image (distorted letters and digits next to an answer box) | Yes | The model reads the characters; they are typed into the box. |
| reCAPTCHA v2 ("I'm not a robot" + picture grid) | Yes | Ticks the box; for each picture round the model picks the matching tiles, then Verify. Handles "click until none are left" rounds. Optionally the audio challenge instead (see "reCAPTCHA audio challenge"). |
| MTCaptcha (`mtcaptcha`) | Yes | The model reads the picture in MTCaptcha's frame; the answer is typed in and MTCaptcha checks it itself. A wrong reading brings a new picture, which is read again. |
| hCaptcha (checkbox + picture challenge) | On approved domains | See "Widgets worked from the page" below. |
| GeeTest v3, GeeTest v4 (slide, icon/word click, nine, gobang, IconCrush, No CAPTCHA), Tencent (slide, click), Lemin cropped | On approved domains | See "Widgets worked from the page" below. GeeTest and Lemin often judge the drag itself; see there. |
| Rotate CAPTCHA (a picture with "Rotate left/right" buttons and Check) | On approved domains | The picture is drawn at 12 turns, numbered, and the model says which stands upright; then the widget's own steps around it. One click is measured, the buttons are clicked that many times, then Check. Passed 2captcha's demo 3/3 with qwen3-vl:8b. Sliders that turn a picture are not covered. |
| Click in order on one picture ("Select in this order" icons inside the picture, e.g. 2captcha ClickCaptcha) | On approved domains | The generic puzzle solver below (passed 2captcha's demo). |
| Other visual puzzles (other click-in-order and sliders) | On approved domains | The generic puzzle solver below. |
| KeyCAPTCHA, CutCaptcha, Prosopo | No | KeyCAPTCHA was shut down; no live CutCaptcha or Prosopo widget could be found to build against (the public demos use a dummy key or never start). |
| AWS WAF CAPTCHA (`aws_waf`: "choose all the ...", "how many ...") | On approved domains | See "AWS WAF and Yandex SmartCaptcha" below. The audio puzzle is `unsupported`. |
| Yandex SmartCaptcha (`yandex`) | Checkbox anywhere; pictures on approved domains | See "AWS WAF and Yandex SmartCaptcha" below. Sliders are `unsupported`. |
| Friendly Captcha, ALTCHA (`proof_of_work`) | Yes | Clicks the widget to start it (both wait for a click), then waits up to two minutes for the browser's calculation. If ALTCHA asks for a code from an image, the model reads it, types it and presses Verify. |
| Press and hold (`press_and_hold`, HUMAN / PerimeterX) | On approved domains | Presses the button once with a still pointer and holds it until the check closes (at most 12 s). The pointer travels to the button like a hand (see Mouse movement), but the hold itself is a still press and nothing else hides that the browser is automated, so HUMAN decides; expect `failed` on most real sites. Do not retry a `failed` hold: ask the site owner for allowlisting. |
| Cloudflare Turnstile (`turnstile`) | Tick box only | Waits for the widget, and if it asks "Verify you are human" presses the box once and waits for Cloudflare's token. The pointer travels to the box like a hand (see Mouse movement), but nothing else hides that the browser is automated, so Cloudflare decides: it passes with Cloudflare's test keys and on sites that let the browser in, and returns `failed` where Cloudflare says no. Do not retry a `failed` Turnstile. |
| reCAPTCHA v3 and invisible (`recaptcha_invisible`) | No | These score the browser and its behaviour; there is no picture for a model to answer. If an invisible reCAPTCHA opens a picture challenge, call solve again and it is handled as v2. |

Expect partial success on reCAPTCHA grids: it depends on the model, and Google often
refuses challenges from datacenter IPs ("Try again later"), which no solver can get past.
A 7B model is enough for text CAPTCHAs; larger models do better on grids.

## Turning it on

1. Start the bundled Ollama and pull a vision model (once):

   ```bash
   docker compose --profile captcha up -d
   docker compose exec ollama ollama pull qwen3-vl:8b-instruct
   ```

   A GPU is strongly recommended; on CPU each answer can take 20–60 seconds.
   Any other OpenAI-compatible server works too (vLLM, LM Studio, llama.cpp, a hosted
   endpoint): set `CAPTCHA_VLM_URL`, `CAPTCHA_VLM_MODEL` and, if needed, `CAPTCHA_VLM_API_KEY`.

2. In `.env`:

   ```bash
   CAPTCHA_SOLVER_ENABLED=true
   CAPTCHA_VLM_URL=http://ollama:11434/v1
   CAPTCHA_VLM_MODEL=qwen3-vl:8b-instruct
   ```

3. `docker compose up -d --build api`

## Using it

Both calls act on the session's current page and need the gateway's API key.

```bash
# What CAPTCHA is on the page?
curl -H "Steel-Api-Key: $KEY" http://host:3000/v1/captcha/detect
# {"kind":"recaptcha_v2"}

# Solve it
curl -H "Steel-Api-Key: $KEY" -H "Content-Type: application/json" \
     -X POST http://host:3000/v1/captcha/solve -d '{"maxRounds":5,"submit":false}'
# {"kind":"recaptcha_v2","solved":true,"status":"solved","rounds":2,"message":"Solved in 2 round(s)."}
```

`status` is one of:

- `solved`: the page confirmed it (a token, a success message, or the puzzle closed).
- `filled`: a text answer was typed in; the site checks it when the form is sent. Pass `"submit": true` to press Enter.
- `failed`, `unsupported`, `not_allowed`, `not_found`: see `message`. Do not retry `unsupported` or `not_allowed`.

A typical agent loop: navigate, call `/v1/captcha/detect`, and if it is not `none`, call
`/v1/captcha/solve` before carrying on.

## Automatic solving

Steel can also solve on its own, so a client that only navigates gets past the CAPTCHA:

- per session: start it with `{"solveCaptcha": true}` on `POST /v1/sessions`;
- for every session, including a client that connects straight to the CDP address without
  creating one: `CAPTCHA_AUTO_SOLVE=true`.

After each page load or URL change it looks for a CAPTCHA (after 2 s and again after 8 s) and
solves it with the same method `/v1/captcha/solve` would pick. It never submits a form, and it fills
a text answer only when the box or its picture says "captcha", so a sign-in code box ("verification
code") is left alone. Puzzles still need `CAPTCHA_PUZZLE_DOMAINS`. Sites in
`CAPTCHA_AUTO_SKIP_DOMAINS` are never touched. A call to `/v1/captcha/solve` waits for an automatic
solve that is already running.

`GET /v1/captcha/auto` says whether it is on and lists the last 20 attempts:

```json
{
  "enabled": true,
  "attempts": [
    {
      "kind": "proof_of_work",
      "solved": true,
      "status": "solved",
      "rounds": 0,
      "message": "The widget finished its calculation.",
      "url": "https://altcha.org/",
      "at": "…",
      "seconds": 1
    }
  ]
}
```

A CAPTCHA that only appears after a click (no page load) is not seen by this: call
`/v1/captcha/solve` for it.

## Friendly Captcha and ALTCHA

Both make the browser do a calculation, and most sites only start it when the visitor clicks
the widget (ALTCHA's "I'm not a robot" box, Friendly Captcha's "I am human" box). The solver
clicks it, then waits for the answer to appear in the form.

ALTCHA can follow the calculation with a code challenge: an image of characters, an answer box
and a Verify button. The solver sends the image to the model, types the reading and presses
Verify. A wrong code makes ALTCHA show an error; the solver starts it again and gets a new code,
up to `maxRounds` codes. ALTCHA is judged by the widget's own state (`verified`), because its
hidden field is filled before the code is checked.

To try it: open https://playground.altcha.org, turn on `mockCodeChallenge` on the Challenge
tab (the code is always 74539) and call solve.

## reCAPTCHA audio challenge

reCAPTCHA v2 offers an audio challenge for people who cannot see the pictures: the headphones
button swaps the grid for a short recording of a few spoken words, an answer box and Verify.
With a speech-to-text server, the solver can answer it:

1. Start a server that speaks the OpenAI transcription API (`POST /v1/audio/transcriptions`).
   The compose file has one, [speaches](https://github.com/speaches-ai/speaches) (faster-whisper),
   in the `captcha` profile next to Ollama, set up for an NVIDIA GPU:

   ```bash
   docker compose --profile captcha up -d
   # download the model once
   docker compose exec api curl -fsS -X POST http://whisper:8000/v1/models/Systran/faster-whisper-small
   ```

   Without a GPU, change its image to `ghcr.io/speaches-ai/speaches:latest-cpu` and delete its
   `deploy` block; `faster-whisper-small` is quick enough on CPU for clips this short. Any other
   compatible server works (faster-whisper-server, whisper.cpp server, LocalAI, a hosted endpoint
   with `CAPTCHA_STT_MODEL=whisper-1`).

2. In `.env`:

   ```bash
   CAPTCHA_AUDIO_FALLBACK=true        # or "first" to skip the picture grid
   CAPTCHA_STT_URL=http://whisper:8000/v1
   CAPTCHA_STT_MODEL=Systran/faster-whisper-small
   # CAPTCHA_STT_API_KEY=             # sent as a Bearer token if set
   # CAPTCHA_STT_TIMEOUT_MS=30000
   ```

3. `docker compose up -d --build api`

With `true`, the audio challenge is tried when the picture rounds end unsolved (or when the
challenge shows no grid); with `first`, it is used straight after the checkbox and the grid is
never shown to the vision model. Nothing changes while `CAPTCHA_STT_URL` is empty.

How it works: the headphones button is pressed, the MP3 is fetched from inside Google's challenge
frame, sent to the server, and the transcript (lower case, no punctuation) typed into the answer
box before Verify. Google often wants two or three correct answers in a row ("Multiple correct
solutions required"); each new recording counts as a round, up to `maxRounds`. If nothing was
heard, the reload button asks for another recording. `solved` comes from the checkbox's tick, which
comes with the `g-recaptcha-response` token. Its clicks follow
the mouse setting (see Mouse movement).

Google often refuses the audio challenge to browsers it does not trust ("Your computer or
network may be sending automated queries", "Try again later"). The solver then stops at once and
returns `failed` with Google's words in `message`. It does not retry or try to get around it;
that browser or IP has to wait.

## Mouse movement

All automated mouse movement on Steel is human-like by default. A move travels a curved path
with eased speed, a little shake and, on long moves, an occasional small overshoot, and ends
exactly on its target. A click lands within a couple of pixels of the point asked for, waits a
moment before pressing and holds the button briefly. This covers:

- every CAPTCHA solver (checkboxes, picture tiles, buttons, the press-and-hold approach, the
  slider handle and its approach, the text answer box), whether it clicks an element or a point;
- the commands API's `click`, `hover` and `drag` (the pointer walks to the element first and
  pauses before pressing).

Two things are deliberately left exact. A drag or slider move made while a button is held keeps
its straight, evenly stepped path, because the solvers measure how the piece follows the pointer.
And the live view relays a person's own mouse, which needs no help.

Set `IRREGULAR_MOUSE=false` in `.env` for direct, instant moves (what Puppeteer and the commands
API did before); rebuild with `docker compose up -d --build api` after changing it. The solver
itself does nothing else to disguise the browser. It does not change what the solvers can solve,
only how the pointer travels. A script that connects its own Puppeteer or Playwright client to the
CDP port drives the mouse itself, so this does not apply to it.

### Random text highlight

Set `RANDOM_TEXT_HIGHLIGHT=true` and, before its first click, the solver drags the mouse across one
to four random neighbouring words of body text on the page, then pauses a moment as if reading
them. It only picks plain text from paragraphs, headings, list items and quotes that is fully on
screen and not covered by anything. It never touches links, buttons, form fields, the CAPTCHA
itself or text with selection turned off, and does nothing if the page has no such text. It runs
once per solve, before any challenge is open: reCAPTCHA closes an open image challenge when you
click outside it, so it never runs between rounds.

The text highlight applies only to the reCAPTCHA and text-CAPTCHA solvers; the other solvers
do not do it.

## Generic puzzle solver

For a puzzle with no dedicated solver, the model is asked what kind it is (grid of pictures,
places to click, slider, picture to turn, typed answer), then one small question at a time. The solver acts,
looks again, and repeats for up to `maxRounds` rounds. For sliders, the model only finds the
handle; two short test moves show how the piece follows it, and the hole is found by matching
the piece's outline (the model is asked only if nothing matches).

- It runs only on the domains in `CAPTCHA_PUZZLE_DOMAINS` (subdomains included). Empty means
  off; anywhere else the result is `not_allowed`.
- `solved` means the puzzle closed, issued a token or the page said so. If only the model thinks it is solved,
  the result is `filled`.
- It needs a model that gives coordinates from 0 to 1000, such as Qwen3-VL. Qwen2.5-VL does not.
- Mouse movement is human-like by default (see Mouse movement), except for drags, which stay
  exact. Nothing else about the browser is disguised.
- It never clicks a link, even when the model points at one, and parts of the page that link to
  other sites (articles or adverts about CAPTCHAs) are not taken for a puzzle. If a start click still
  leaves the page, it goes back once and tries again.

### Widgets worked from the page

These widgets' structure is known, so less is left to the model. hCaptcha, GeeTest, Tencent and
Lemin still run only on approved domains; MTCaptcha is a text CAPTCHA and runs everywhere, like other text CAPTCHAs.

- **hCaptcha**: the checkbox inside hCaptcha's frame is ticked directly. A token straight away is
  `solved`. Otherwise the picture challenge opens. Its instruction is read from the frame and given
  to the model with the picture, so the model only has to find things:

  - "Drag ..." ("the matching puzzle piece into the gap", "each character to its matching
    character"): the model points to the piece and then to where it goes, and the piece is dragged
    there. For "each" or "all" it is asked again after every drag until it says none is left.
  - Anything else ("Select two objects that do not follow the pattern", "Click on ..."): the model
    points to each thing to click.

  Then the frame's own button (Next / Verify / Skip) is pressed and the next picture is answered
  the same way, up to `maxRounds`. `solved` comes from hCaptcha's `h-captcha-response` token. If no
  challenge of this shape is open, the generic solver takes over.

- **MTCaptcha**: waits until the real picture has loaded (it shows a blank one first), reads it,
  types the answer into MTCaptcha's box and waits for its `mtcaptcha-verifiedtoken`.
- **GeeTest v3**: "Click to verify", then the hole is read from GeeTest's own canvases (the picture
  with and without it) and the slider dragged that far; no model is needed. `solved` comes from
  GeeTest's own `geetest_validate` field. When GeeTest shows "Network failure" its check is used up;
  the result says to reload the page for a new one.
- **GeeTest v4** (class names like `geetest_box_59561f78 geetest_box`): "Click to verify", then by
  challenge type. _Slide_: the background (with the real hole and decoys of other shapes) and the
  piece are read from GeeTest's own images, and the hole with the piece's outline is found; no
  model. The slider is dragged straight there and the piece's real place is checked before
  letting go. _Icon / word_ ("click in order") and _nine_ (3x3 pictures): the model gets the
  instruction with its small icons and the picture in one shot and points at each thing; then OK.
  _Gobang_ ("line up five", class `geetest_winlinze`, 5x5) and _match_ ("IconCrush", line up three,
  3x3): every cell names its picture in the page (a background image, or a `geetest_item_K` class),
  so the move is worked out with no model: the one drag of a spare picture into the gap of a line of
  four, or the one swap of two neighbours that makes three in a row. _No CAPTCHA_: GeeTest judges
  the click alone; the solver waits for its success mark. A challenge that cannot be read (pictures
  not loaded, an instruction icon missing, the model finding nothing, no move on the board) is
  swapped for a new one with GeeTest's refresh button, up to `maxRounds`. Other types are reported
  as `unsupported`. `solved` comes from the `geetest_success` class.
  Tried live on 2captcha's demo: the piece lands on the right hole to the pixel, but GeeTest
  answers "Please try again", because it judges the drag; the result says so.
- **Tencent CAPTCHA** (TCaptcha, a popup frame from `turing.captcha.qcloud.com`): once the site has
  opened it. _Slide_: the piece's outline is taken from what changes when the slider moves a little,
  and the hole of that shape is found in the picture (the model only if none fits); the piece is
  dragged there. _Click_ ("请依次点击" with small icons, or a written instruction): the model points
  at each thing in order, then the confirm button (确定) is pressed. The ticket goes to the site's
  own callback; `solved` is Tencent's success cover, or the popup closing without a failure. Both
  were solved live with Tencent's test AppIds.
- **Lemin cropped CAPTCHA** (`#lemin-cropped-captcha`, fields `lemin_answer` and
  `lemin_challenge_id`): the model points at the loose piece and at the gap, and the piece is
  dragged there; `solved` is `lemin_answer` being filled. The site's form is not sent. Lemin's
  service was not serving its widget when this was written, so this follows its known markup and
  is tested only against a stand-in.

Drags and clicks in these widgets are plain and straight. Where a widget rejects a correctly placed
drag, it is judging how the pointer moved; the solver reports that and does not try to get past it.

## AWS WAF and Yandex SmartCaptcha

- **AWS WAF CAPTCHA** (`aws_waf`): found from AWS's own script (`*.awswaf.com`) and its container
  (`#captcha-container` or an `awswaf` element). It runs only on `CAPTCHA_PUZZLE_DOMAINS`: the
  widget is a site's bot wall, so getting past it is for sites you own or may automate; elsewhere
  the result is `not_allowed` and nothing is clicked. On the interstitial it presses Begin. The
  instruction is read from the page and given to the model with the picture: for "choose all the
  ..." the model points to each matching picture, which is clicked; for "how many ..." it counts
  and the number is typed in. Then Confirm. `solved` comes from a new `aws-waf-token` cookie or
  the widget closing. The audio puzzle is reported as `unsupported`.
- **Yandex SmartCaptcha** (`yandex`): the "I'm not a robot" checkbox in Yandex's frame is ticked on
  any domain, because that is a single click with no answer worked out; a token in `smart-token`
  straight away is `solved`. If Yandex then opens a picture challenge, it is answered only on
  `CAPTCHA_PUZZLE_DOMAINS` (otherwise `not_allowed`). For "click the pictures in this order" the
  model sees the strip of outlines and the picture together and points to the objects in order;
  points outside the picture are dropped, then Submit is pressed. Sliders are `unsupported`.

Both were built from the published integration (AWS's `AwsWafCaptcha` JavaScript API, Yandex's
`smart-token` field and frames) and tested against stand-in widgets; neither has been run against
the real widget yet, so expect to adjust selectors the first time one is met live (`CAPTCHA_DEBUG=true`).

## Use responsibly

Only use the solver on sites you own or are allowed to automate. Many sites' terms forbid
getting past their CAPTCHA. For your own sites, allowlisting your Steel server's IP in
Cloudflare or your WAF is more reliable than solving.
