"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, ExternalLink, KeyRound, Send, Settings2, Sparkles, Trash2, X } from "lucide-react";
import { useChessAi } from "./ChessAiProvider";

function renderInlineBold(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function FormattedMessageText({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <div className="space-y-1.5">
      {lines.map((raw, i) => {
        const line = raw.trim();
        if (!line) return null;
        if (line.startsWith("- ") || line.startsWith("* ")) {
          return (
            <div key={i} className="flex gap-1.5 items-start">
              <span className="text-emerald-400 mt-0.5 shrink-0">•</span>
              <span>{renderInlineBold(line.slice(2))}</span>
            </div>
          );
        }
        return <p key={i}>{renderInlineBold(line)}</p>;
      })}
    </div>
  );
}

export function ChessAiDrawer() {
  const router = useRouter();
  const {
    open,
    setOpen,
    busy,
    messages,
    contextState,
    askAi,
    jumpToPly,
    clearMessages,
    model,
    setModel,
    rateTier,
    setRateTier,
    userApiKey,
    setUserApiKey,
    serverKeyConfigured,
    geminiReady,
    rateStatus,
  } = useChessAi();

  const [draft, setDraft] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [keyDraft, setKeyDraft] = useState(userApiKey);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setKeyDraft(userApiKey);
  }, [userApiKey]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  const starterChips = useMemo(() => {
    if (contextState.activeGame) {
      return [
        "Why is this move not better?",
        "What was the turning point of this match?",
        "What pattern am I repeating across all games?",
        "Give me a 15-minute drill plan from my data",
      ];
    }
    if (contextState.pageName === "Opening Lab") {
      return [
        "Which move 1–10 leak costs me the most rating?",
        "Compare my White vs Black repertoire strength",
        "What should I prep first before move 10?",
        "Build a 15-minute opening study plan",
      ];
    }
    if (contextState.pageName === "Mistake Patterns") {
      return [
        "What is my biggest tactical blind spot and how do I fix it?",
        "Give me a 15-minute daily practice checklist",
        "Are my mistakes mostly tactical or time-trouble?",
        "Which opening causes my worst blunders?",
      ];
    }
    return [
      "Summarize my true strengths & weaknesses across all games",
      "Which move 1–10 leak should I fix first?",
      "Build a 15-minute daily improvement routine from my data",
      "What tactical motif hurts my rating the most?",
    ];
  }, [contextState.activeGame, contextState.pageName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || busy) return;
    const q = draft;
    setDraft("");
    await askAi(q);
  };

  return (
    <>
      {/* Subtle Ask AI Button (mobile only; desktop uses sidebar trigger or Cmd+K) */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="lg:hidden fixed bottom-4 right-4 z-40 inline-flex items-center gap-1.5 px-3 py-2 rounded-full text-xs font-medium shadow-lg border cursor-pointer no-print"
          style={{
            backgroundColor: "var(--surface)",
            borderColor: "var(--border)",
            color: "var(--text)",
          }}
          aria-label="Ask Chess Analyzer AI"
        >
          <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
          <span>Ask AI</span>
        </button>
      )}

      {/* Slide-over Drawer */}
      {open && (
        <aside
          className="fixed bottom-4 right-4 z-50 w-[min(94vw,430px)] h-[min(84dvh,640px)] rounded-2xl border shadow-2xl flex flex-col overflow-hidden no-print"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          aria-label="Chess Analyzer AI Assistant"
        >
          {/* Header */}
          <div
            className="px-4 py-3 border-b flex items-center justify-between gap-2"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center text-emerald-400 shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold leading-none">Chess Analyzer AI</span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] font-medium ${
                      geminiReady
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-white/[0.06] text-[var(--muted)]"
                    }`}
                  >
                    {geminiReady
                      ? model === "gemini-4-neon"
                        ? "Neon 4"
                        : "Helium"
                      : "Local"}
                  </span>
                </div>
                <div className="text-[10px] truncate mt-1 tabular-nums" style={{ color: "var(--muted)" }}>
                  {geminiReady && rateStatus
                    ? `50% cap · ${rateStatus.remainingDay}/${rateStatus.limitDay} left today`
                    : `Context: ${contextState.pageName}`}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setSettingsOpen((s) => !s)}
                className={`p-1.5 rounded-lg hover:bg-white/10 cursor-pointer ${
                  settingsOpen ? "text-emerald-400 bg-white/10" : ""
                }`}
                title="Google Gemini & 50% rate-limit settings"
                aria-label="AI settings"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={clearMessages}
                  className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                  title="Clear chat"
                  aria-label="Clear chat"
                >
                  <Trash2 className="w-3.5 h-3.5 opacity-70" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                title="Close Chess Analyzer AI"
                aria-label="Close AI"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Model + 50% Bandwidth Connection Panel */}
          {settingsOpen && (
            <div
              className="px-4 py-3 border-b space-y-3 text-xs"
              style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
            >
              <div className="space-y-1.5">
                <div className="font-medium text-[11px]" style={{ color: "var(--muted)" }}>
                  Google Gemini Model
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setModel("gemini-helium")}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer ${
                      model === "gemini-helium"
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "hover:bg-white/[0.04]"
                    }`}
                    style={model !== "gemini-helium" ? { borderColor: "var(--border)" } : undefined}
                  >
                    Gemini Helium (Fast)
                  </button>
                  <button
                    type="button"
                    onClick={() => setModel("gemini-4-neon")}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer ${
                      model === "gemini-4-neon"
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                        : "hover:bg-white/[0.04]"
                    }`}
                    style={model !== "gemini-4-neon" ? { borderColor: "var(--border)" } : undefined}
                  >
                    Gemini 4 Neon (Deep)
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="font-medium text-[11px]" style={{ color: "var(--muted)" }}>
                  Rate-Limit Guard (50% of API Bandwidth)
                </div>
                <select
                  value={rateTier}
                  onChange={(e) => setRateTier(e.target.value as "free" | "tier1")}
                  className="w-full rounded-lg border px-2.5 py-1.5 text-[11px]"
                  style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                >
                  <option value="free">50% of Free Tier (7 req/min · 125 req/day)</option>
                  <option value="tier1">50% of Paid Tier 1 (30 req/min · 1,000 req/day)</option>
                </select>
              </div>

              {serverKeyConfigured ? (
                <div className="text-[11px] text-emerald-300">
                  Server Google Gemini key is connected. Ready to coach using your full analyzed essence.
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[11px]" style={{ color: "var(--muted)" }}>
                      Google AI Studio API Key
                    </span>
                    <a
                      href="https://aistudio.google.com/apikey"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[11px] text-emerald-400 hover:underline inline-flex items-center gap-1"
                    >
                      Get key <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={keyDraft}
                      onChange={(e) => setKeyDraft(e.target.value)}
                      placeholder="AIza..."
                      className="flex-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-mono"
                      style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                    />
                    <button
                      type="button"
                      onClick={() => setUserApiKey(keyDraft)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                  <p className="text-[10px]" style={{ color: "var(--muted)" }}>
                    Stored locally in your browser and sent only to the Chess Analyzer server route to call Gemini. Leave blank to keep using Local Coach.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Messages */}
          <div className="flex-1 overflow-y-auto scroller p-3.5 space-y-3 text-xs">
            {!geminiReady && !settingsOpen && (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="w-full rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-left flex items-center justify-between gap-2 hover:bg-emerald-500/15 cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 text-[11px] text-emerald-200">
                  <KeyRound className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>Connect Google Gemini for deep personalized coaching (50% rate cap built in)</span>
                </span>
                <span className="text-[11px] font-semibold text-emerald-300 shrink-0">Setup →</span>
              </button>
            )}

            {messages.length === 0 ? (
              <div className="space-y-3">
                <div
                  className="rounded-xl border p-3 leading-relaxed"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  Every question automatically includes the{" "}
                  <strong>consolidated essence</strong> of all your analyzed games — opening leaks
                  (-1.5+), tactical motifs, habits, and the active board position.
                </div>
                <div className="space-y-1.5">
                  <div
                    className="text-[11px] font-semibold uppercase tracking-wide"
                    style={{ color: "var(--muted)" }}
                  >
                    Try asking
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {starterChips.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() => askAi(chip)}
                        className="text-left px-3 py-2 rounded-xl border hover:border-emerald-500/40 hover:bg-emerald-500/10 transition-colors cursor-pointer"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col gap-1 ${m.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[92%] rounded-xl px-3 py-2.5 leading-relaxed ${
                      m.role === "user"
                        ? "bg-emerald-600 text-white"
                        : m.source === "error"
                          ? "border border-rose-500/40 bg-rose-500/10 text-rose-200"
                          : "border"
                    }`}
                    style={
                      m.role === "assistant" && m.source !== "error"
                        ? { backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }
                        : undefined
                    }
                  >
                    {m.role === "assistant" && m.modelLabel && (
                      <div className="text-[10px] mb-1 opacity-65 font-medium">{m.modelLabel}</div>
                    )}
                    <FormattedMessageText text={m.text} />
                    {m.bullets && m.bullets.length > 0 && (
                      <ul className="mt-2 space-y-1 list-disc list-inside opacity-90">
                        {m.bullets.map((b, idx) => (
                          <li key={idx}>{b}</li>
                        ))}
                      </ul>
                    )}
                    {m.actions && m.actions.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {m.actions.map((act, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => {
                              if (act.jumpToPly != null) {
                                jumpToPly(act.jumpToPly);
                              } else if (act.prompt) {
                                askAi(act.prompt);
                              } else if (act.href) {
                                router.push(act.href);
                              }
                            }}
                            className="px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/25 font-medium text-[11px] cursor-pointer"
                          >
                            {act.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
            {busy && (
              <div className="text-[11px] italic" style={{ color: "var(--muted)" }}>
                {geminiReady
                  ? `Consulting ${model === "gemini-4-neon" ? "Gemini 4 Neon" : "Gemini Helium"} with your analyzed games...`
                  : "Analyzing locally..."}
              </div>
            )}
            <div ref={endRef} />
          </div>

          {/* Input */}
          <form
            onSubmit={handleSubmit}
            className="p-2.5 border-t flex items-center gap-1.5"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          >
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Ask about your openings, motifs, or this position..."
              className="flex-1 rounded-lg border px-3 py-2 text-xs outline-none focus:border-emerald-500"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            />
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              className="p-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 cursor-pointer"
              aria-label="Send message"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </form>
        </aside>
      )}
    </>
  );
}
