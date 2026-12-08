// The gallery's player: a card's video opens in a dialog, with the card's
// title and its note on the take.
{
  const dialog = document.getElementById("player");
  const video = document.getElementById("video");
  for (const button of document.querySelectorAll("button.thumb")) {
    button.addEventListener("click", () => {
      const card = button.closest("article");
      document.getElementById("player-title").textContent =
        card.querySelector("h2").textContent;
      document.getElementById("player-note").textContent = card
        .querySelector(".take")
        .textContent.trim();
      video.poster = button.querySelector("img").src;
      video.src = button.dataset.video;
      dialog.showModal();
      video.play().catch(() => {});
    });
  }
  const close = () => dialog.close();
  document.getElementById("close").addEventListener("click", close);
  // A click on the backdrop lands on the dialog itself.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("close", () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
  });
}
