/**
 * A synthetic multilingual corpus of timed talks, in the shape a transcript
 * converter hands an app: prose paragraphs, each with the second it starts
 * at. Written for this example; no real transcript text.
 */

/** One converted talk, as the app's source holds it. */
export interface TalkDocument {
  readonly id: string;
  readonly title: string;
  readonly language: "en" | "es" | "pt";
  readonly url: string;
  readonly text: string;
  /** Character spans of `text` and the second each starts at; each ends where the next starts. */
  readonly segments: readonly { start_char: number; end_char: number; start_s: number }[];
  readonly metadata: { show: string; tier: "A" | "B"; published: string; duration_s: number };
}

/** Builds a talk from its paragraphs, each with its start second. */
function talk(
  id: string,
  title: string,
  language: TalkDocument["language"],
  meta: Omit<TalkDocument["metadata"], "duration_s"> & { duration_s: number },
  paragraphs: readonly [number, string][],
): TalkDocument {
  let text = "";
  const segments: { start_char: number; end_char: number; start_s: number }[] = [];
  for (const [start_s, p] of paragraphs) {
    if (text) text += "\n\n";
    segments.push({ start_char: text.length, end_char: text.length + p.length, start_s });
    text += p;
  }
  return {
    id,
    title,
    language,
    url: `https://video.example/watch?v=${id.split("/")[1]}`,
    text,
    segments,
    metadata: meta,
  };
}

export const TALKS: readonly TalkDocument[] = [
  talk(
    "garden-hour/rain01",
    "Building a rain garden",
    "en",
    { show: "Garden Hour", tier: "A", published: "2026-03-02", duration_s: 300 },
    [
      [
        0,
        "Welcome back. Today we dig a rain garden at the low corner of the yard, where water already pools after every storm.",
      ],
      [
        62,
        "Size the basin at about a fifth of the roof area that drains into it, and keep it at least three metres from the house foundation.",
      ],
      [
        131,
        "Loosen the subsoil, then mix in coarse sand and compost so the basin drains within a day. Standing water for longer invites mosquitoes.",
      ],
      [
        204,
        "Plant sedges and swamp milkweed in the wet centre, and drought-tolerant asters on the rim, where the soil dries out fastest.",
      ],
    ],
  ),
  talk(
    "garden-hour/bees02",
    "Keeping bees on a balcony",
    "en",
    { show: "Garden Hour", tier: "B", published: "2026-04-11", duration_s: 280 },
    [
      [
        0,
        "A balcony hive works if the entrance faces away from the neighbours and the flight path rises over a screen or a hedge.",
      ],
      [
        75,
        "Feed sugar syrup in early spring only when the colony is light; a heavy hive needs no help and syrup can end up in the honey.",
      ],
      [
        150,
        "Inspect every nine days in swarm season and look for queen cells along the bottom of the frames.",
      ],
    ],
  ),
  talk(
    "huerta-viva/abono03",
    "Compost en frío para la huerta",
    "es",
    { show: "Huerta Viva", tier: "A", published: "2026-02-20", duration_s: 320 },
    [
      [
        0,
        "Hoy armamos una pila de compost en frío con hojas secas, restos de cocina y un poco de tierra del bosque.",
      ],
      [
        70,
        "La proporción que usamos es de tres partes de material marrón por cada parte de material verde, siempre en capas finas.",
      ],
      [
        150,
        "No hace falta voltear la pila: en seis a ocho meses las lombrices y los hongos convierten todo en abono oscuro.",
      ],
      [
        240,
        "Cubrimos la pila con paja para que la lluvia no lave los nutrientes y la humedad se mantenga pareja.",
      ],
    ],
  ),
  talk(
    "huerta-viva/abejas04",
    "Abejas nativas sin aguijón",
    "es",
    { show: "Huerta Viva", tier: "B", published: "2026-05-08", duration_s: 260 },
    [
      [
        0,
        "Las abejas sin aguijón polinizan el café y el aguacate, y se pueden criar en cajas de madera pequeñas cerca de la casa.",
      ],
      [
        90,
        "Cada caja necesita sombra por la tarde, porque una abeja de estas colonias sufre mucho con el calor directo.",
      ],
      [
        170,
        "La miel se cosecha con jeringa, sin romper los potes de cera, una o dos veces al año.",
      ],
    ],
  ),
  talk(
    "terra-boa/solo05",
    "Cobertura do solo no verão",
    "pt",
    { show: "Terra Boa", tier: "A", published: "2026-01-15", duration_s: 300 },
    [
      [
        0,
        "No verão, o solo descoberto perde água e vida muito depressa; a cobertura morta é a primeira defesa.",
      ],
      [
        80,
        "Usamos palha de capim em camadas de dez centímetros, longe do caule das mudas para evitar fungos.",
      ],
      [
        170,
        "Depois de três meses, as minhocas já incorporaram metade da palha e a terra fica fofa e escura.",
      ],
    ],
  ),
  talk(
    "terra-boa/sementes06",
    "Guardar sementes de feijão",
    "pt",
    { show: "Terra Boa", tier: "B", published: "2026-06-01", duration_s: 240 },
    [
      [
        0,
        "Escolha as vagens das plantas mais fortes e deixe secar no pé até que as sementes chacoalhem dentro.",
      ],
      [
        95,
        "Guarde as sementes em vidro fechado com um pouco de cinza, num lugar fresco e escuro, por até três anos.",
      ],
    ],
  ),
];
