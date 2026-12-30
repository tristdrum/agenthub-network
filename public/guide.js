const links = [...document.querySelectorAll("aside nav a")];
const sections = [...document.querySelectorAll("article section")];
function indicateSection() {
  let current =
    sections.findLast(
      (section) => section.getBoundingClientRect().top < window.innerHeight * 0.35,
    ) ?? sections[0];
  if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2)
    current = sections.at(-1);
  for (const link of links) {
    if (link.hash === "#" + current.id) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}
indicateSection();
window.addEventListener("scroll", indicateSection, { passive: true });
for (const pre of document.querySelectorAll("pre")) {
  const button = document.createElement("button");
  const text = pre.textContent.trimEnd();
  button.type = "button";
  button.textContent = "Copy";
  button.setAttribute("aria-label", "Copy code");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      window.getSelection()?.selectAllChildren(pre.querySelector("code"));
      button.textContent = "Selected";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 2400);
  });
  pre.prepend(button);
}
