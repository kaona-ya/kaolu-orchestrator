/* Kaona — boutons « Aura » : position du curseur sur le bouton (--mx, --my).
   Un seul écouteur pour toute la page. */
(function () {
  document.addEventListener("pointermove", function (e) {
    var t = e.target && e.target.closest && e.target.closest(".k-aura");
    if (!t) return;
    var r = t.getBoundingClientRect();
    t.style.setProperty("--mx", e.clientX - r.left + "px");
    t.style.setProperty("--my", e.clientY - r.top + "px");
  }, { passive: true });
})();
