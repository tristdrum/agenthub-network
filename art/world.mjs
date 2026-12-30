import { createCanvas } from "@napi-rs/canvas";
import { feature } from "topojson-client";
import { geoOrthographic, geoGraticule10, geoPath, geoEquirectangular } from "d3-geo";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const atlas = JSON.parse(
  readFileSync(new URL("./node_modules/world-atlas/land-50m.json", import.meta.url)),
);
const land = feature(atlas, atlas.objects.land);
const tau = Math.PI * 2,
  D = Math.PI / 180;
const size = 1920,
  r = 942,
  mid = 960,
  cv = createCanvas(size, size),
  ctx = cv.getContext("2d");
const proj = geoOrthographic()
  .rotate([-13, -9, -10])
  .scale(r)
  .translate([mid, mid])
  .precision(0.22);
const path = geoPath(proj, ctx);
const mask = createCanvas(3600, 1800),
  m = mask.getContext("2d");
m.fillStyle = "white";
m.beginPath();
geoPath(
  geoEquirectangular()
    .scale(1800 / Math.PI)
    .translate([1800, 900]),
  m,
)(land);
m.fill();
const alpha = m.getImageData(0, 0, 3600, 1800).data;
const inLand = (lon, lat) =>
  alpha[4 * (Math.floor((lon + 180) * 10) + 3600 * Math.floor((90 - lat) * 10)) + 3] > 120;
function disk() {
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(mid, mid, r, 0, tau);
  ctx.clip();
  const grad = ctx.createRadialGradient(
    mid - r * 0.44,
    mid - r * 0.68,
    0,
    mid - r * 0.35,
    mid - r * 0.62,
    r * 1.73,
  );
  for (const [p, c] of [
    [0, "#7bb7ff"],
    [0.17, "#4e8aff"],
    [0.42, "#255cee"],
    [0.62, "#2046cc"],
    [0.76, "#1531a4"],
    [0.92, "#091f75"],
    [1, "#102b8c"],
  ])
    grad.addColorStop(p, c);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const glare = ctx.createRadialGradient(mid, mid, 0, mid, mid, r);
  for (const [p, c] of [
    [0, "#86cbff00"],
    [0.79, "#87adff00"],
    [0.92, "#86bcff15"],
    [0.98, "#8bceff44"],
    [1, "#c5eaff99"],
  ])
    glare.addColorStop(p, c);
  ctx.fillStyle = glare;
  ctx.fillRect(0, 0, size, size);
  ctx.beginPath();
  path(geoGraticule10());
  ctx.strokeStyle = "rgba(209,231,255,.21)";
  ctx.lineWidth = 1.6;
  ctx.stroke();
}
function points(spacing, ratio) {
  ctx.save();
  for (let lat = -85; lat <= 85; lat += spacing) {
    const n = Math.round((360 * Math.cos(lat * D)) / spacing);
    for (let i = 0; i < n; i++) {
      const lon = (i * 360) / n - 180;
      const b =
        Math.cos((lon - 13) * D) * Math.cos(lat * D) * Math.cos(9 * D) +
        Math.sin(lat * D) * Math.sin(9 * D);
      if (b <= 0.005 || !inLand(lon, lat)) continue;
      const [x, y] = proj([lon, lat]),
        xx = (x - mid) / r,
        yy = (y - mid) / r;
      const s = r * D * spacing * ratio,
        theta = Math.atan2(yy, xx);
      const light = Math.max(0, Math.min(1, 0.45 - 0.5 * yy - 0.24 * xx + 0.24 * b));
      ctx.fillStyle = "rgba(6,25,107,.54)";
      ctx.beginPath();
      ctx.ellipse(x + 1.2 * b, y + 2.1 * b, s * b, s, theta, 0, tau);
      ctx.fill();
      const rr = 190 + light * 65,
        gg = 209 + light * 46;
      ctx.fillStyle = "rgb(" + Math.round(rr) + "," + Math.round(gg) + ",255)";
      ctx.beginPath();
      ctx.ellipse(x, y, Math.max(0.38, s * b), s, theta, 0, tau);
      ctx.fill();
    }
  }
  ctx.restore();
}
function halo() {
  const glow = ctx.createRadialGradient(
    mid - r * 0.42,
    mid - r * 0.6,
    0,
    mid - r * 0.42,
    mid - r * 0.6,
    r * 0.88,
  );
  glow.addColorStop(0, "rgba(230,244,255,.23)");
  glow.addColorStop(0.84, "rgba(190,226,255,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();
}
disk();
points(1.24, 0.38);
halo();
for (const [width, name] of [
  [1040, "world"],
  [580, "world-small"],
]) {
  execFileSync(
    "magick",
    [
      "png:-",
      "-resize",
      String(width),
      "-quality",
      "62",
      "-define",
      "heic:speed=4",
      "../public/brand/" + name + ".avif",
    ],
    { input: cv.toBuffer("image/png") },
  );
}
