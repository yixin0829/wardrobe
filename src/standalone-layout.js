// navigator.standalone also covers an existing iOS Home Screen installation.
export function configureStandaloneLayout(window) {
  const displayMode = window.matchMedia("(display-mode: standalone)");
  const isIOS = /iP(ad|hone|od)/.test(window.navigator.userAgent)
    || (window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1);
  const update = () => window.document.documentElement.classList.toggle(
    "is-ios-standalone",
    isIOS && (displayMode.matches || window.navigator.standalone === true),
  );

  update();
  displayMode.addEventListener("change", update);
  return () => displayMode.removeEventListener("change", update);
}
