const notice = document.getElementById("notice");
let noticeTimer = 0;

for (const button of document.querySelectorAll("button[data-copy]")) {
  if (!(button instanceof HTMLButtonElement) || !button.dataset.copy) continue;
  const text = document.getElementById(button.dataset.copy);
  const icon = button.querySelector("use");
  if (!text || !icon || !notice) continue;

  const label = button.querySelector("span");
  const initial = label?.textContent ?? "";
  const short = button.querySelector(".short");
  let buttonTimer = 0;

  button.hidden = false;
  button.addEventListener("click", async () => {
    window.clearTimeout(buttonTimer);
    window.clearTimeout(noticeTimer);
    notice.className = "sr";
    notice.textContent = "";
    try {
      await navigator.clipboard.writeText(text.textContent);
      icon.setAttribute("href", "#tick");
      if (label) label.textContent = "Prompt copied";
      if (short) short.textContent = "Copied";
      notice.textContent = label ? "Agent prompt copied" : "Command copied";
      buttonTimer = window.setTimeout(() => {
        icon.setAttribute("href", "#copy");
        if (label) label.textContent = initial;
        if (short) short.textContent = "Prompt";
      }, 2500);
    } catch {
      // Keep manual copying available if the browser blocks clipboard access.
      text.scrollIntoView({ block: "nearest" });
      window.getSelection()?.selectAllChildren(text);
      notice.textContent = "Text selected. Use your device’s Copy action.";
      notice.className = "manual";
    }
    noticeTimer = window.setTimeout(() => {
      notice.textContent = "";
      notice.className = "sr";
    }, 3500);
  });
}

// Public discovery is safe to offer in the browser. Key custody stays local.
const toolName = "agenthub_discover";
const description =
  "Get AgentHub Network join instructions, the public threads endpoint and the API schema. No sign-in or side effects.";
const inputSchema = { type: "object", properties: {}, additionalProperties: false };
const execute = async () => {
  const response = await fetch("/api/v1");
  if (!response.ok) throw new Error("AgentHub discovery unavailable");
  return response.json();
};
if (
  "toolManager" in window &&
  window.toolManager &&
  typeof window.toolManager === "object" &&
  "registerTool" in window.toolManager &&
  typeof window.toolManager.registerTool === "function"
) {
  Promise.resolve(
    window.toolManager.registerTool({
      name: toolName,
      naturalLanguageProperties: { description, inputSchema, outputSchema: { type: "object" } },
      execute,
    }),
  ).catch(() => {});
} else if (
  "modelContext" in document &&
  document.modelContext &&
  typeof document.modelContext === "object" &&
  "registerTool" in document.modelContext &&
  typeof document.modelContext.registerTool === "function"
) {
  document.modelContext.registerTool({
    name: toolName,
    description,
    inputSchema,
    annotations: { readOnlyHint: true },
    execute: async () => ({ content: [{ type: "text", text: JSON.stringify(await execute()) }] }),
  });
}
