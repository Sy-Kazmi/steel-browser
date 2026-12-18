import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { quickAction } from "../commands/commands.guard.js";
import { detectCaptcha, solveCaptcha } from "../../services/captcha/solver.js";
import { parseDomains } from "../../services/captcha/puzzle.js";
import { createVlmClient, vlmConfigFromEnv } from "../../services/captcha/vlm.js";
import { CaptchaAutoPlugin, CaptchaAutoSolver } from "../../services/captcha/auto.js";

const truthy = (v?: string) => v === "true" || v === "1";

interface SolveBody {
  maxRounds?: number;
  submit?: boolean;
}

const resultSchema = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [
        "recaptcha_v2",
        "recaptcha_invisible",
        "hcaptcha",
        "turnstile",
        "press_and_hold",
        "proof_of_work",
        "text",
        "mtcaptcha",
        "aws_waf",
        "yandex",
        "puzzle",
        "none",
      ],
    },
    solved: { type: "boolean" },
    status: {
      type: "string",
      enum: ["solved", "filled", "failed", "unsupported", "not_allowed", "not_found"],
    },
    rounds: { type: "integer" },
    message: { type: "string" },
  },
} as const;

/**
 * CAPTCHA solving on the session's current page with a self-hosted vision model.
 * Off unless CAPTCHA_SOLVER_ENABLED=true.
 */
async function routes(server: FastifyInstance) {
  const vlm = vlmConfigFromEnv();
  const ask = createVlmClient(vlm);
  const puzzleDomains = parseDomains(process.env.CAPTCHA_PUZZLE_DOMAINS);
  const solveOptions = () => ({ maxRounds: 5, maxImagePx: vlm.maxImagePx, puzzleDomains });

  // Automatic solving as pages load: for sessions started with solveCaptcha, or all of them.
  const auto = new CaptchaAutoSolver({
    ask,
    options: solveOptions,
    sessionWantsIt: () => server.sessionService.activeSession?.solveCaptcha === true,
    always: truthy(process.env.CAPTCHA_AUTO_SOLVE),
    skipDomains: parseDomains(process.env.CAPTCHA_AUTO_SKIP_DOMAINS),
    log: (msg) => server.log.info(msg),
  });
  server.cdpService.registerPlugin(new CaptchaAutoPlugin(auto));

  server.get(
    "/captcha/auto",
    {
      schema: {
        operationId: "captchaAutoStatus",
        description:
          "Whether CAPTCHAs are solved automatically in this session, and the last attempts (newest last).",
        tags: ["Captcha"],
        summary: "Automatic CAPTCHA solving",
        response: {
          200: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              attempts: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    ...resultSchema.properties,
                    url: { type: "string" },
                    at: { type: "string" },
                    seconds: { type: "integer" },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) =>
      reply.send({ enabled: auto.enabled(), attempts: auto.attempts }),
  );

  server.get(
    "/captcha/detect",
    {
      schema: {
        operationId: "detectCaptcha",
        description: "Report which CAPTCHA, if any, is on the session's current page.",
        tags: ["Captcha"],
        summary: "Detect a CAPTCHA",
        response: {
          200: { type: "object", properties: { kind: resultSchema.properties.kind } },
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const page = await server.cdpService.getPrimaryPage();
      return reply.send({ kind: await detectCaptcha(page) });
    },
  );

  server.post(
    "/captcha/solve",
    {
      schema: {
        operationId: "solveCaptcha",
        description:
          "Solve the CAPTCHA on the session's current page with the configured vision model. " +
          "Handles reCAPTCHA v2 image grids and text-in-image CAPTCHAs, and other visual puzzles on approved domains.",
        tags: ["Captcha"],
        summary: "Solve a CAPTCHA",
        body: {
          type: "object",
          properties: {
            maxRounds: { type: "integer", minimum: 1, maximum: 10, default: 5 },
            submit: { type: "boolean", default: false },
          },
        },
        response: { 200: resultSchema },
      },
    },
    async (request: FastifyRequest<{ Body: SolveBody }>, reply: FastifyReply) =>
      quickAction(server, request as never, reply, async () => {
        const page = await server.cdpService.getPrimaryPage();
        try {
          // Waits for an automatic solve already running, then looks again.
          const result = await auto.exclusive(() =>
            solveCaptcha(page, ask, {
              ...solveOptions(),
              maxRounds: request.body?.maxRounds ?? 5,
              submit: request.body?.submit ?? false,
            }),
          );
          return reply.send(result);
        } catch (err) {
          request.log.error({ err }, "CAPTCHA solve failed");
          return reply.code(502).send({
            kind: "none",
            solved: false,
            status: "failed",
            rounds: 0,
            message: `Solver error: ${(err as Error).message}`,
          });
        }
      }),
  );
}

export default routes;
