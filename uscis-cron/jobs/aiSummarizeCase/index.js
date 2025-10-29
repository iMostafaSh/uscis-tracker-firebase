// functions/aiSummarizeCase/index.js
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import OpenAI from "openai";

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

export const aiSummarizeCase = onCall(
  {
    region: "us-central1",
    secrets: [OPENAI_API_KEY],
    enforceAppCheck: false,
    timeoutSeconds: 15,
    memory: "256MiB",
  },
  async (request) => {
    const { text, lang = "en" } = request.data || {};
    if (typeof text !== "string" || !text.trim()) {
      throw new HttpsError("invalid-argument", "Missing 'text' (string).");
    }
    const client = new OpenAI({ apiKey: OPENAI_API_KEY.value() });

    const prompt =
      `Summarize the following USCIS/immigration case update in 2 short sentences. ` +
      `Language=${lang}. Avoid legal advice or guarantees.\n\nTEXT:\n${text}`;

    const resp = await client.responses.create({
      model: "gpt-4o-mini",
      input: prompt,
      max_output_tokens: 140,
    });

    const summary =
      (resp.output_text && resp.output_text.trim()) ||
      (resp.output?.[0]?.content?.[0]?.text?.trim()) ||
      "";

    return { summary };
  }
);
