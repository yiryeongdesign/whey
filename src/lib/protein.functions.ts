import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const InputSchema = z.object({
  description: z.string().max(500).optional().default(""),
  image_data_url: z
    .string()
    .max(8_000_000)
    .regex(/^data:image\/(png|jpe?g|webp|gif);base64,/)
    .optional(),
}).refine((v) => (v.description && v.description.trim().length > 0) || !!v.image_data_url, {
  message: "Provide a description or an image",
});

const ResponseSchema = z.object({
  items: z.array(
    z.object({
      food_name: z.string(),
      protein_g: z.number(),
    }),
  ),
  total_protein_g: z.number(),
});

function localProteinEstimate(description?: string, image_data_url?: string) {
  const text = description?.trim().toLowerCase() ?? "";
  const estimates = [
    { name: "egg", pattern: /(\d+)\s*eggs?/g, value: 6 },
    { name: "egg", pattern: /\begg\b/g, value: 6 },
    { name: "chicken", pattern: /\bchicken\b/g, value: 30 },
    { name: "turkey", pattern: /\bturkey\b/g, value: 25 },
    { name: "beef", pattern: /\bbeef\b|\bsteak\b/g, value: 25 },
    { name: "salmon", pattern: /\bsalmon\b|\bfish\b/g, value: 22 },
    { name: "tofu", pattern: /\btofu\b/g, value: 10 },
    { name: "yogurt", pattern: /\byogurt\b/g, value: 8 },
    { name: "cheese", pattern: /\bcheese\b/g, value: 7 },
    { name: "beans", pattern: /\bbeans\b|\blentils\b|\bchickpeas\b/g, value: 8 },
    { name: "peanut butter", pattern: /\bpeanut butter\b/g, value: 8 },
    { name: "protein shake", pattern: /\bprotein shake\b|\bwhey\b/g, value: 20 },
    { name: "bread", pattern: /\bbread\b|\bslice of bread\b/g, value: 3 },
    { name: "salad", pattern: /\bsalad\b/g, value: 5 },
    { name: "rice", pattern: /\brace\b/g, value: 4 },
    { name: "pasta", pattern: /\bpasta\b/g, value: 7 },
    { name: "apple", pattern: /\bapple\b|\bbanana\b|\borange\b/g, value: 1 },
  ];

  const items: Array<{ food_name: string; protein_g: number }> = [];
  const matchedFoods = new Set<string>();

  for (const { name, pattern, value } of estimates) {
    let match: RegExpExecArray | null;
    const regex = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    while ((match = regex.exec(text))) {
      const count = match[1] ? Number(match[1]) : 1;
      const total = Math.max(1, count) * value;
      const label = count > 1 ? `${count} ${name}` : name;
      items.push({ food_name: label, protein_g: total });
      matchedFoods.add(name);
    }
  }

  for (const { name, pattern, value } of estimates) {
    if (matchedFoods.has(name)) continue;
    const regex = new RegExp(pattern.source, pattern.flags);
    if (regex.test(text)) {
      items.push({ food_name: name, protein_g: value });
      matchedFoods.add(name);
    }
  }

  if (items.length === 0) {
    if (text) {
      items.push({ food_name: text.length > 40 ? text.slice(0, 40).trim() + "…" : text, protein_g: 10 });
    } else if (image_data_url) {
      items.push({ food_name: "food", protein_g: 10 });
    } else {
      items.push({ food_name: "food", protein_g: 10 });
    }
  }

  const total = items.reduce((sum, item) => sum + item.protein_g, 0);
  return { items, total_protein_g: total };
}

export const estimateProtein = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => InputSchema.parse(input))
  .handler(async ({ data }) => {
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) {
      if (process.env.NODE_ENV === "production") {
        throw new Error("LOVABLE_API_KEY not configured");
      }
      return localProteinEstimate(data.description, data.image_data_url);
    }

    const userContent: Array<Record<string, unknown>> = [];
    const text = data.description?.trim()
      ? data.description.trim()
      : "Estimate the protein content of the food shown in this image.";
    userContent.push({ type: "text", text });
    if (data.image_data_url) {
      userContent.push({ type: "image_url", image_url: { url: data.image_data_url } });
    }

    const res = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "google/gemini-2.5-flash",
        messages: [
          {
            role: "system",
            content:
              "You estimate protein content of foods. Identify foods (from text and/or the image) and return a JSON object with `items` (each: food_name string, protein_g number) and total_protein_g (sum). Be realistic and concise. Use common food values.",
          },
          { role: "user", content: userContent },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "report_protein",
              description: "Report the estimated protein breakdown.",
              parameters: {
                type: "object",
                properties: {
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        food_name: { type: "string" },
                        protein_g: { type: "number" },
                      },
                      required: ["food_name", "protein_g"],
                    },
                  },
                  total_protein_g: { type: "number" },
                },
                required: ["items", "total_protein_g"],
              },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "report_protein" } },
      }),
    });

    if (res.status === 429) throw new Error("Rate limit hit — try again in a moment.");
    if (res.status === 402) throw new Error("AI credits exhausted. Add credits to continue.");
    if (!res.ok) throw new Error(`AI gateway error ${res.status}`);

    const json = await res.json();
    const call = json.choices?.[0]?.message?.tool_calls?.[0];
    if (!call) throw new Error("AI returned no estimate");
    const parsed = ResponseSchema.parse(JSON.parse(call.function.arguments));
    return parsed;
  });
