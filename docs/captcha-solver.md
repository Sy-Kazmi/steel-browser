# CAPTCHA solver (self-hosted vision model)

This fork adds a CAPTCHA solver to the API. It looks at the CAPTCHA on the session's
current page, asks a vision language model what to do, and clicks or types the answer.
The model runs on your own hardware through any OpenAI-compatible endpoint, so no
CAPTCHA images are sent to a third-party solving service.

## What it can and cannot solve

| CAPTCHA | Supported | How |
|---|---|---|
| Text in an image (distorted letters and digits next to an answer box) | Yes | The model reads the characters; they are typed into the box. |
| reCAPTCHA v2 ("I'm not a robot" + picture grid) | Yes | Ticks the box; for each picture round the model picks the matching tiles, then Verify. Handles "click until none are left" rounds. |
| MTCaptcha (`mtcaptcha`) | Yes | The model reads the picture in MTCaptcha's frame; the answer is typed in and MTCaptcha checks it itself. A wrong reading brings a new picture, which is read again. |
| hCaptcha (checkbox + picture challenge) | On approved domains | See "Widgets worked from the page" below. |
| GeeTest v3/v4 sliders, click-in-order, rotate, other visual puzzles | On approved domains | The generic puzzle solver below. |
| AWS WAF CAPTCHA (`aws_waf`: "choose all the ...", "how many ...") | On approved domains | See "AWS WAF and Yandex SmartCaptcha" below. The audio puzzle is `unsupported`. |
| Yandex SmartCaptcha (`yandex`) | Checkbox anywhere; pictures on approved domains | See "AWS WAF and Yandex SmartCaptcha" below. Sliders are `unsupported`. |
| Friendly Captcha, ALTCHA (`proof_of_work`) | Yes | Clicks the widget to start it (both wait for a click), then waits up to two minutes for the browser's calculation. If ALTCHA asks for a code from an image, the model reads it, types it and presses Verify. |
| Press and hold | No | Detected as `press_and_hold` and reported as `unsupported`; it judges the visitor, not an answer. |
| Cloudflare Turnstile, reCAPTCHA v3 and invisible (`recaptcha_invisible`) | No | These score the browser and its behaviour; there is no picture for a model to answer. If an invisible reCAPTCHA opens a picture challenge, call solve again and it is handled as v2. |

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
{"enabled":true,"attempts":[{"kind":"proof_of_work","solved":true,"status":"solved","rounds":0,
  "message":"The widget finished its calculation.","url":"https://altcha.org/","at":"…","seconds":1}]}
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

## Mouse movement

By default the solver clicks the way Puppeteer does: the pointer jumps straight to the middle
of the element. Set `CAPTCHA_IRREGULAR_MOUSE=true` in `.env` and it instead moves along a curved,
uneven path (eased speed, a little shake, an occasional small overshoot) to a random spot inside
the element, pauses, then presses. It applies to every click the reCAPTCHA and text-CAPTCHA
solvers make: the checkbox, picture tiles, the Verify button and the text answer box. It does not change what
the solver can solve, only how the pointer travels. Rebuild with `docker compose up -d --build api`
after changing it.

### Random text highlight

Set `RANDOM_TEXT_HIGHLIGHT=true` and, before its first click, the solver drags the mouse across one
to four random neighbouring words of body text on the page, then pauses a moment as if reading
them. It only picks plain text from paragraphs, headings, list items and quotes that is fully on
screen and not covered by anything. It never touches links, buttons, form fields, the CAPTCHA
itself or text with selection turned off, and does nothing if the page has no such text. It runs
once per solve, before any challenge is open: reCAPTCHA closes an open image challenge when you
click outside it, so it never runs between rounds.

Both flags apply only to the reCAPTCHA and text-CAPTCHA solvers. The generic puzzle solver below
moves the mouse directly and ignores them.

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
- Mouse movement is plain and direct. It does not disguise the browser or imitate a person.
- It never clicks a link, even when the model points at one, and parts of the page that link to
  other sites (articles or adverts about CAPTCHAs) are not taken for a puzzle. If a start click still
  leaves the page, it goes back once and tries again.

### Widgets worked from the page

These widgets' structure is known, so less is left to the model. hCaptcha and GeeTest still run only
on approved domains; MTCaptcha is a text CAPTCHA and runs everywhere, like other text CAPTCHAs.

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
