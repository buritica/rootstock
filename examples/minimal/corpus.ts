// Synthetic data for the example app: a made-up neighborhood tool library.
// No real people, places or records.
import { contentHashOf } from "../../src/source/index.ts";

export interface Note {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly people: readonly string[];
  readonly project: string | null;
}

export const NOTES: readonly Note[] = [
  {
    id: "notes/lending-rules.md",
    title: "Lending rules",
    body: "Members borrow up to three tools at once.\n\nPower tools need a short safety walkthrough with Ines Okafor before the first loan.\n\nLate returns pause borrowing for one week.",
    people: ["Ines Okafor"],
    project: null,
  },
  {
    id: "notes/workshop-move.md",
    title: "Workshop move",
    body: "The workshop moves from the church basement to the old bike shop on Alder Street in spring.\n\nTomas Reyes is collecting quotes for shelving and a new ventilation fan.",
    people: ["Tomas Reyes"],
    project: "Workshop move",
  },
  {
    id: "notes/repair-cafe.md",
    title: "Repair cafe",
    body: "Repair cafe runs on the first Saturday of each month.\n\nVolunteers fix lamps, toasters and bicycles while visitors watch and learn.\n\nIt is coordinated by Ines Okafor and Tomas Reyes.",
    people: ["Ines Okafor", "Tomas Reyes"],
    project: "Repair cafe",
  },
  {
    id: "notes/inventory.md",
    title: "Inventory count",
    body: "The yearly inventory found 212 tools, 9 of them missing.\n\nThe missing items are mostly chisels and a tile cutter.",
    people: [],
    project: null,
  },
];

export interface ChatDay {
  readonly id: string;
  readonly body: string;
  readonly speakers: readonly string[];
}

export const CHAT: readonly ChatDay[] = [
  {
    id: "chat/volunteers/2026-03-02",
    body: "Ines Okafor: who can cover the Saturday desk?\nPriya Natarajan: I can take the morning shift.",
    speakers: ["Ines Okafor", "Priya Natarajan"],
  },
  {
    id: "chat/volunteers/2026-03-03",
    body: "Priya Natarajan: the tile cutter turned up in the van.\nTomas Reyes: great, marking it found.",
    speakers: ["Priya Natarajan", "Tomas Reyes"],
  },
];

export function pushRecordOf(day: ChatDay) {
  const fields = {
    body: day.body,
    title: day.id,
    updatedAt: "2026-03-04T00:00:00.000Z",
    meta: { speakers: day.speakers },
  };
  return { id: day.id, ...fields, contentHash: contentHashOf(fields) };
}
