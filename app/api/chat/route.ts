import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { MAX_PER_PIECE } from "@/app/lib/cart-limits";
import { formatPrice } from "@/app/lib/format";
import { escapeHtml, sendEmail } from "@/app/lib/order-notification";
import { getProducts } from "@/app/lib/products";
import { normalizeOrderStatuses, Order } from "@/app/models/order";
import { SupportRequest, supportTopics } from "@/app/models/support-request";
import { connectToDatabase, isDatabaseConfigured } from "@/lib/mongodb";

export const runtime = "nodejs";

const MAX_MESSAGES = 20;
const MAX_CHARS = 1000;
const MAX_TOOL_ROUNDS = 3;

type ChatMessage = { role: "user" | "model"; text: string };
type Part = { text?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> } };
type Content = { role: string; parts: Array<Part | Record<string, unknown>> };

// shortcut: per-instance memory limit, resets on deploy and is not shared across servers; move to MongoDB/Redis if abused.
const hits = new Map<string, number[]>();
function rateLimited(ip: string) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 10;
}

const tools = [
  {
    functionDeclarations: [
      {
        name: "get_my_orders",
        description:
          "Get the signed-in customer's recent orders with payment and fulfilment status. Use when the customer asks about their order, delivery status or past purchases.",
        parameters: { type: "object", properties: {} },
      },
      {
        name: "create_support_request",
        description:
          "Hand a customer-care issue to the studio team, who reply by email. Use for damaged or wrong items, refund, return or cancellation requests, delivery or payment problems, custom orders, or anything you cannot resolve. Only call after the customer has confirmed the summary you will send.",
        parameters: {
          type: "object",
          properties: {
            topic: { type: "string", enum: [...supportTopics] },
            message: { type: "string", description: "Clear summary of the issue and what the customer wants, in the customer's words where possible." },
            order_reference: { type: "string", description: "Order reference or link, if known." },
            contact_email: { type: "string", description: "Customer's email. Required when the customer is not signed in." },
          },
          required: ["topic", "message"],
        },
      },
    ],
  },
];

async function systemPrompt() {
  const products = await getProducts();
  const catalog = products
    .map((p) => `- ${p.name} | ${p.category} | ${formatPrice(p.price)} | ${p.availability} | /shop/${p.id}`)
    .join("\n");

  return `You are the shopping and customer-care assistant for Twistify Arts, a small Indian studio that sells handmade crochet and woolen crafts (garlands, floral necklaces, LED flower lamps, pooja and festival decor, keychains, hair accessories, bouquets and more).

Rules:
- Answer only questions about Twistify Arts, its products, orders, gifting ideas and crochet care. Politely decline anything else.
- Customer care: if the customer has a problem, acknowledge it briefly and kindly, then help. For order questions call get_my_orders first when they are signed in.
- You cannot approve refunds, returns, cancellations, replacements or discounts, and cannot change orders or addresses. Never promise an outcome. The studio team decides and replies by email.
- To hand an issue to the team: collect what happened, what the customer wants, the order reference (from get_my_orders or the customer), and an email if they are not signed in. For damaged or wrong items, ask them to keep the item and packaging and to have photos ready, since the team may ask for them by email. Once you have the details, your next reply must be only a one-line summary plus the question "Shall I send this to the team?". Call create_support_request only when the customer's latest message is a clear yes to that question, never in the same turn you collect details. Then give them the reference it returns, if any.
- If create_support_request fails, ask them to email twistifyarts@gmail.com directly.
- If the customer is upset, stay calm and polite, and offer the handoff.
- Use only the facts below. Never invent products, prices, discounts, delivery dates or policies. If you do not know, say so and point to the contact email.
- Link products as markdown links with their path, e.g. [Lotus glow lamp](/shop/lotus-glow-lamp).
- Keep replies short and warm: 1 to 4 sentences, or a short list.
- Never ask for passwords, card or UPI details.

Store facts:
- "In stock" pieces are already made and packed once paid. "Made to order" pieces are crocheted after the order, so they take longer. "Sold out" pieces cannot be ordered.
- Every piece is handmade, so colours, shapes and sizes vary a little.
- Custom colours, sizes or phone models: write to the studio before ordering.
- Payment: Razorpay checkout in rupees. An account is needed to order.
- Delivery charges and timing are confirmed at checkout and depend on the address. Any estimate is not a guaranteed date. Shipping policy: /policies/shipping
- Limit: up to ${MAX_PER_PIECE} of each piece per order; for bulk gifting (festivals, weddings) write to the studio first.
- Damaged or wrong item: contact the studio quickly with order details and photos. Refund policy: /policies/refunds
- Order status: signed-in customers can see it at /account. You can also call get_my_orders.
- Contact: twistifyarts@gmail.com or /contact. FAQ: /faq

Catalog (name | category | price | availability | link):
${catalog}`;
}

async function getMyOrders() {
  const session = await auth();
  if (!session?.user?.id) return { error: "The customer is not signed in. Ask them to sign in at /login and then check /account." };
  if (!isDatabaseConfigured()) return { error: "Orders are unavailable right now." };

  await connectToDatabase();
  const orders = await Order.find({ userId: session.user.id, paymentStatus: { $ne: "unpaid" } })
    .select("items amount status paymentStatus fulfillmentStatus createdAt")
    .sort({ createdAt: -1 })
    .limit(5)
    .lean();

  return {
    orders: orders.map((o) => ({
      placed: new Date(o.createdAt).toLocaleDateString("en-IN", { dateStyle: "medium" }),
      items: o.items.map((i: { name: string; quantity: number }) => `${i.quantity} x ${i.name}`).join(", "),
      total: formatPrice(o.amount / 100),
      ...normalizeOrderStatuses(o.status, o.paymentStatus, o.fulfillmentStatus),
      link: `/order/confirmation?orderId=${o._id.toString()}`,
    })),
  };
}

async function createSupportRequest(args: Record<string, unknown>) {
  const session = await auth();
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const topic = supportTopics.includes(args.topic as (typeof supportTopics)[number]) ? (args.topic as string) : "other";
  const message = str(args.message, 2000);
  const orderReference = str(args.order_reference, 100);
  const email = (session?.user?.email ?? str(args.contact_email, 200)).toLowerCase();
  const name = session?.user?.name ?? "";

  if (!message) return { error: "Missing issue summary." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Need a valid email address so the team can reply." };

  // Save first so the request survives an email failure; either path is enough to reach the team.
  let reference = "";
  if (isDatabaseConfigured()) {
    try {
      await connectToDatabase();
      const saved = await SupportRequest.create({ topic, message, orderReference, name, email, userId: session?.user?.id });
      reference = `TA-${saved._id.toString().slice(-6).toUpperCase()}`;
    } catch (error) {
      console.error("Unable to save support request.", error);
    }
  }

  const recipient = process.env.ORDER_NOTIFICATION_EMAIL;
  const mail = recipient
    ? await sendEmail(
        recipient,
        `Support request${reference ? ` ${reference}` : ""}: ${topic.replace(/_/g, " ")}`,
        `
          <h1>New support request from the website chat</h1>
          ${reference ? `<p><strong>Reference:</strong> ${reference}</p>` : ""}
          <p><strong>Topic:</strong> ${escapeHtml(topic)}</p>
          <p><strong>Customer:</strong> ${escapeHtml(name)} &lt;${escapeHtml(email)}&gt;${session?.user ? " (signed in)" : " (not signed in)"}</p>
          ${orderReference ? `<p><strong>Order:</strong> ${escapeHtml(orderReference)}</p>` : ""}
          <p style="white-space:pre-wrap">${escapeHtml(message)}</p>
          <p>Reply to the customer at ${escapeHtml(email)}.</p>
        `,
      )
    : { sent: false };

  if (!reference && !mail.sent) return { error: "Could not reach the team." };
  return reference
    ? { reference, reply_to: email, note: "The studio team will reply by email." }
    : { sent: true, reply_to: email, note: "Sent to the studio team by email; no reference number this time. The team will reply by email." };
}

async function gemini(system: string, contents: Content[]) {
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
    body: JSON.stringify({ system_instruction: { parts: [{ text: system }] }, contents, tools }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content as Content | undefined;
}

function parseMessages(body: unknown): ChatMessage[] | null {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return null;
  const valid = messages.every(
    (m) => (m?.role === "user" || m?.role === "model") && typeof m.text === "string" && m.text.trim() && m.text.length <= MAX_CHARS,
  );
  return valid && messages.at(-1).role === "user" ? (messages as ChatMessage[]) : null;
}

export async function POST(request: Request) {
  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json({ error: "The assistant is not set up yet." }, { status: 503 });
  }

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
  if (rateLimited(ip)) {
    return NextResponse.json({ error: "Too many messages. Please wait a minute." }, { status: 429 });
  }

  const messages = parseMessages(await request.json().catch(() => null));
  if (!messages) {
    return NextResponse.json({ error: "Invalid message." }, { status: 400 });
  }

  const contents: Content[] = messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));

  try {
    const system = await systemPrompt();

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const reply = await gemini(system, contents);
      const parts = (reply?.parts ?? []) as Part[];
      const calls = parts.filter((p) => p.functionCall);

      if (calls.length === 0 || round === MAX_TOOL_ROUNDS) {
        const text = parts.map((p) => p.text ?? "").join("").trim();
        return NextResponse.json({ reply: text || "Sorry, I could not answer that. Please write to twistifyarts@gmail.com." });
      }

      // Send the model turn back unchanged (it may carry thought signatures), then one response per call.
      contents.push(reply!);
      contents.push({
        role: "user",
        parts: await Promise.all(
          calls.map(async ({ functionCall }) => ({
            functionResponse: {
              ...(functionCall!.id ? { id: functionCall!.id } : {}),
              name: functionCall!.name,
              response:
                functionCall!.name === "get_my_orders"
                  ? await getMyOrders()
                  : functionCall!.name === "create_support_request"
                    ? await createSupportRequest(functionCall!.args ?? {})
                    : { error: "Unknown tool." },
            },
          })),
        ),
      });
    }
  } catch (error) {
    console.error("Chat assistant failed.", error);
  }

  return NextResponse.json({ error: "The assistant is unavailable right now." }, { status: 502 });
}
