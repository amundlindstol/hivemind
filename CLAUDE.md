# Hivemind: notes for coding sessions

## Keep the guide current

`src/ui/guide.ts` holds the welcome card's tour, the plain-language ("explain like I'm
five") guide to how the simulation decides things, and the technical notes shown under
How it works. It is part of every change:

- A new or changed behaviour (traffic, safety, decisions, planning, perception, faults):
  update the matching `LEVELS` or `IDEAS` entry in plain words, and its `TECH_NOTES` entry.
- A new toolbar tool, tab or layer: add it to `SCREEN` (`tests/guide.test.ts` fails until you do).
- A moved or renamed dashboard panel: keep its `data-tour` attribute and the `TOUR` step that points at it.
- Write for someone who has never seen a mine site: short sentences, everyday comparisons,
  no jargon in the plain-language text. The jargon goes in the "What really runs" part.
