// The introduction's demo videos.
{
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
