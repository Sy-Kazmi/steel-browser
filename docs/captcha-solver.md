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
| hCaptcha | Not yet | Reported as `unsupported`. |
| Cloudflare Turnstile, reCAPTCHA v3, invisible checks | No | These score the browser and its behaviour; there is no picture for a model to answer. |

Expect partial success on reCAPTCHA grids: it depends on the model, and Google often
refuses challenges from datacenter IPs ("Try again later"), which no solver can get past.
A 7B model is enough for text CAPTCHAs; larger models do better on grids.

## Turning it on

1. Start the bundled Ollama and pull a vision model (once):

   ```bash
   docker compose --profile captcha up -d
   docker compose exec ollama ollama pull qwen2.5vl:7b
   ```

   A GPU is strongly recommended; on CPU each answer can take 20–60 seconds.
   Any other OpenAI-compatible server works too (vLLM, LM Studio, llama.cpp, a hosted
   endpoint): set `CAPTCHA_VLM_URL`, `CAPTCHA_VLM_MODEL` and, if needed, `CAPTCHA_VLM_API_KEY`.

2. In `.env`:

   ```bash
   CAPTCHA_SOLVER_ENABLED=true
   CAPTCHA_VLM_URL=http://ollama:11434/v1
   CAPTCHA_VLM_MODEL=qwen2.5vl:7b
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

- `solved`: the site confirmed it (reCAPTCHA ticked).
- `filled`: a text answer was typed in; the site checks it when the form is sent. Pass `"submit": true` to press Enter.
- `failed`, `unsupported`, `not_found`: see `message`.

A typical agent loop: navigate, call `/v1/captcha/detect`, and if it is not `none`, call
`/v1/captcha/solve` before carrying on.

## Mouse movement

By default the solver clicks the way Puppeteer does: the pointer jumps straight to the middle
of the element. Set `CAPTCHA_IRREGULAR_MOUSE=true` in `.env` and it instead moves along a curved,
uneven path (eased speed, a little shake, an occasional small overshoot) to a random spot inside
the element, pauses, then presses. It applies to every click the solver makes: the reCAPTCHA
checkbox, picture tiles, the Verify button and the text answer box. It does not change what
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

## Use responsibly

Only use the solver on sites you own or are allowed to automate. Many sites' terms forbid
getting past their CAPTCHA. For your own sites, allowlisting your Steel server's IP in
Cloudflare or your WAF is more reliable than solving.
