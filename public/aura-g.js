/* Kaona — boutons « Aura » : position horizontale du curseur sur le bouton (--mx).
   Un seul écouteur pour toute la page. */
(function () {
  document.addEventListener("pointermove", function (e) {
    var t = e.target && e.target.closest && e.target.closest(".k-aura");
    if (!t) return;
    t.style.setProperty("--mx", e.clientX - t.getBoundingClientRect().left + "px");
  }, { passive: true });
})();
