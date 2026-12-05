import { buildSite, isSiteId } from "../src/sim/site";
const arg = process.argv[2];
const s = buildSite(isSiteId(arg) ? arg : "quarry");
const marks = new Map<string, string>();
for (const p of s.piles) {
  marks.set(`${p.loaderSpot.x},${p.loaderSpot.y}`, "L");
  marks.set(`${p.truckSpot.x},${p.truckSpot.y}`, "T");
  for (const c of p.cells) marks.set(`${c.x},${c.y}`, p.id);
}
for (const d of s.dumps) marks.set(`${d.dumpSpot.x},${d.dumpSpot.y}`, "D");
for (const c of s.parking) marks.set(`${c.x},${c.y}`, "P");
for (const c of s.fuelBay) marks.set(`${c.x},${c.y}`, "F");
for (const t of s.clearTargets) for (const c of t.cells) marks.set(`${c.x},${c.y}`, "R");
for (const k of s.corridors) for (const c of k.cells) marks.set(`${c.x},${c.y}`, "|");
console.log(s.grid.toAscii((x, y) => marks.get(`${x},${y}`)));
