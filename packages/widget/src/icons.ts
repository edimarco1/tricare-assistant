// 24x24 stroke icons (static path data, built with createElementNS, never innerHTML).
const P: Record<string, string[]> = {
  chat: ["M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12z", "M8.5 10.5h7", "M8.5 13.5h4.5"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  plus: ["M12 5v14", "M5 12h14"],
  send: ["M4 12l16-8-6 16-2.5-6.5z", "M11.5 13.5L20 4"],
  stop: ["M7 7h10v10H7z"],
  plan: ["M9 6h11", "M9 12h11", "M9 18h11", "M4.5 6h.01", "M4.5 12h.01", "M4.5 18h.01"],
  search: ["M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z", "M15.5 15.5L20 20"],
  check: ["M5 12.5l4.5 4.5L19 7"],
  judge: ["M12 4v16", "M5 8h14", "M5 8l-2.5 6a3 3 0 0 0 5 0z", "M19 8l-2.5 6a3 3 0 0 0 5 0z", "M8 20h8"],
  loop: ["M4 12a8 8 0 0 1 14-5.3L20 9", "M20 4v5h-5", "M20 12a8 8 0 0 1-14 5.3L4 15", "M4 20v-5h5"],
  pen: ["M4 20h4L19 9l-4-4L4 16z", "M13.5 6.5l4 4"],
  cpu: ["M7 7h10v10H7z", "M10 3v4", "M14 3v4", "M10 17v4", "M14 17v4", "M3 10h4", "M3 14h4", "M17 10h4", "M17 14h4"],
  bolt: ["M13 3L5 14h6l-1 7 8-11h-6z"],
  warn: ["M12 4L2.5 20h19z", "M12 10v4.5", "M12 17.5h.01"],
  info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5", "M12 7.5h.01"],
  ext: ["M14 4h6v6", "M20 4l-9 9", "M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"],
  doc: ["M7 3h7l5 5v13H7z", "M14 3v5h5"],
  pdf: ["M7 3h7l5 5v13H7z", "M14 3v5h5", "M9.5 13h5", "M9.5 16.5h5"],
  layers: ["M12 4l9 5-9 5-9-5z", "M3 14l9 5 9-5"],
  up: ["M14 5l5 5-5 5", "M19 10h-8a6 6 0 0 0-6 6v3"],
  chevron: ["M9 6l6 6-6 6"],
  help: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6", "M12 17h.01"],
  quote: ["M6 17c-1.5 0-2.5-1.2-2.5-3 0-3 2-6 5-7", "M15 17c-1.5 0-2.5-1.2-2.5-3 0-3 2-6 5-7"],
  // bug inside a circle (debug toggle)
  debug: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M9.5 10.5a2.5 2.5 0 0 1 5 0v3.5a2.5 2.5 0 0 1-5 0z", "M7 12h2.5", "M14.5 12H17", "M7.5 15.5h2", "M14.5 15.5h2", "M10.3 8.4L9.3 7", "M13.7 8.4l1-1.4"],
  gear: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M19 12l2-1-1-3-2.2.2-1.3-1.3L16.7 5l-3-1-1 2h-1.4l-1-2-3 1 .2 2.2-1.3 1.3L4 8.3l-1 3 2 1v1.4l-2 1 1 3 2.2-.2 1.3 1.3-.2 2.2 3 1 1-2h1.4l1 2 3-1-.2-2.2 1.3-1.3 2.2.2 1-3-2-1z"],
};

const NS = "http://www.w3.org/2000/svg";
export function icon(name: keyof typeof P | string, size = 18, cls = "ic"): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", cls);
  for (const d of P[name] ?? P.info) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}
