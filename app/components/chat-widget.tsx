"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

type Message = { role: "user" | "model"; text: string };

const greeting: Message = {
  role: "model",
  text: "Hello! I can help you find a piece, check your order, or sort out a problem with a delivery, refund or return. How can I help?",
};

// Only site-relative links become clickable, so the model cannot send shoppers off-site.
function renderText(text: string) {
  return text
    .replace(/\*\*/g, "")
    .split(/(\[[^\]]+\]\(\/[^)\s]*\))/g)
    .map((chunk, i) => {
      const link = chunk.match(/^\[([^\]]+)\]\((\/[^)\s]*)\)$/);
      return link ? (
        <Link key={i} href={link[2]} className="text-link">
          {link[1]}
        </Link>
      ) : (
        chunk
      );
    });
}

export function ChatWidget() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([greeting]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, open]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    const text = input.trim();
    if (!text || busy) return;

    const next = [...messages, { role: "user" as const, text }];
    setMessages(next);
    setInput("");
    setBusy(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The greeting is UI only; the API history must start with the shopper. Keep the last 20 turns.
        body: JSON.stringify({ messages: next.slice(1).slice(-20) }),
      });
      const data = await res.json();
      setMessages([...next, { role: "model", text: data.reply ?? data.error ?? "Something went wrong." }]);
    } catch {
      setMessages([...next, { role: "model", text: "I could not connect. Please try again." }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed bottom-4 right-4 z-40 flex flex-col items-end gap-3 font-sans" data-lenis-prevent>
      {open ? (
        <section
          id="chat-panel"
          aria-label="Shopping assistant"
          className="flex h-[min(32rem,calc(100dvh-6rem))] w-[min(22rem,calc(100vw-2rem))] flex-col border border-(--border) bg-(--cream) shadow-(--shadow-soft)"
        >
          <header className="flex items-center justify-between border-b border-(--border) px-4 py-3">
            <p className="font-semibold text-(--ink)">Ask Twistify</p>
            <button type="button" onClick={() => setOpen(false)} className="min-h-11 min-w-11 text-(--muted)" aria-label="Close chat">
              ✕
            </button>
          </header>
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-4 text-(length:--step-small)" aria-live="polite">
            {messages.map((m, i) => (
              <p
                key={i}
                className={`max-w-[85%] whitespace-pre-wrap px-3 py-2 ${m.role === "user" ? "ml-auto bg-(--ink) text-(--paper)" : "bg-white text-(--ink)"}`}
              >
                {m.role === "model" ? renderText(m.text) : m.text}
              </p>
            ))}
            {busy ? <p className="text-(--muted)">Typing...</p> : null}
          </div>
          <form onSubmit={send} className="flex border-t border-(--border)">
            <label htmlFor="chat-input" className="sr-only">
              Your message
            </label>
            <input
              id="chat-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              maxLength={1000}
              placeholder="Ask about a piece or your order"
              className="min-h-12 flex-1 bg-white px-3 text-(length:--step-small) text-(--ink) outline-none"
            />
            <button type="submit" disabled={busy || !input.trim()} className="btn min-h-12 px-4">
              Send
            </button>
          </form>
        </section>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls="chat-panel"
        className="btn shadow-(--shadow-soft)"
      >
        {open ? "Close chat" : "Chat with us"}
      </button>
    </div>
  );
}
