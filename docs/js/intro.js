// The introduction's copy buttons and demo videos. A button's labels after a
// copy come from its data-done and data-failed, so each language gives its own.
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
  // The demos play by themselves, unless motion is reduced.
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const apply = () => {
    for (const video of document.querySelectorAll("video.demo")) {
      if (still.matches) {
        video.pause();
      } else {
        video.play().catch(() => {});
      }
    }
  };
  apply();
  still.addEventListener("change", apply);
}
