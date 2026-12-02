// Copy buttons on the "Prompt to paste" boxes.
// Each button copies the text of the <pre> in its own box. textContent
// drops the <mark> highlight tags, so placeholders copy as plain "[KID NAMES]".
document.querySelectorAll(".prompt .copy").forEach((button) => {
  button.addEventListener("click", async () => {
    const pre = button.closest(".prompt").querySelector(".prompt-text");
    try {
      await navigator.clipboard.writeText(pre.textContent);
      button.textContent = "Copied";
    } catch {
      // Clipboard can be blocked (old browser, page not on https, or a
      // browser setting). Fall back: highlight the prompt so it's one
      // keystroke to copy, and try the older copy command on it.
      const range = document.createRange();
      range.selectNodeContents(pre);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = document.execCommand("copy") ? "Copied" : "Selected; now copy";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  });
});
