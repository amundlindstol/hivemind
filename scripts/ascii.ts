import { buildQuarrySite } from "../src/sim/site";
const s = buildQuarrySite();
const marks = new Map<string, string>();
for (const p of s.piles) {
  marks.set(`${p.loaderSpot.x},${p.loaderSpot.y}`, "L");
  marks.set(`${p.truckSpot.x},${p.truckSpot.y}`, "T");
  for (const c of p.cells) marks.set(`${c.x},${c.y}`, p.id);
}
for (const d of s.dumps) marks.set(`${d.dumpSpot.x},${d.dumpSpot.y}`, "D");
for (const c of s.parking) marks.set(`${c.x},${c.y}`, "P");
console.log(s.grid.toAscii((x, y) => marks.get(`${x},${y}`)));
