export type MetadataKind = "movie" | "series" | "season" | "episode";
export type MetadataQuery = {
  kind: MetadataKind; title?: string; year?: number; tmdbId?: number; season?: number; episode?: number;
};
export type MetadataRequest =
  | { action: "inspect" | "forget" }
  | { action: "import"; xml: string }
  | ({ action: "lookup"; token?: string; language: string; remember: boolean } & MetadataQuery);

export type Credit = { name: string; job?: string | null; role?: string | null; portrait?: string };
export type Supplement = {
  title?: string; originalTitle?: string; overview?: string; rating?: string; series?: string;
  year?: number; season?: number; episode?: number; tmdbId?: number; score?: number; duration?: number;
  kind?: MetadataKind; genres?: string[]; people?: Credit[]; poster?: string;
};
export type MetadataReply = {
  enabled: boolean;
  data: { [K in keyof Supplement]: Supplement[K] | null } | null;
};
