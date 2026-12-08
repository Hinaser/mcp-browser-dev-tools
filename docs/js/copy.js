// Copy buttons: each copies the text of the element its data-copy names. Its
// labels after a copy come from data-done and data-failed, so each language
// gives its own.
{
  for (const button of document.querySelectorAll(".copy")) {
    const label = button.textContent;
    button.addEventListener("click", async () => {
      const text =
        document.getElementById(button.dataset.copy)?.textContent ?? "";
      try {
        await navigator.clipboard.writeText(text.trim());
        button.textContent = button.dataset.done;
      } catch {
        button.textContent = button.dataset.failed;
      }
      setTimeout(() => {
        button.textContent = label;
      }, 1600);
    });
  }
}
