export type Author = { id: number; name: string; avatar?: string; followers?: number };

export type VideoCard = {
  /** Stable series identifier within this source; preserve large IDs as strings. */
  series_id?: string;
  season?: number;
  id: number;
  /** Optional content kind: defaults to `"video"`; `"post"` renders as a post card and opens PostDetail. */
  kind?: "video" | "post";
  title: string;
  cover: string;
  cover_fallbacks?: string[];
  description?: string;
  tags: string[];
  score: number;
  episode_count: number;
  total_episodes: number;
  /** Optional latest-episode display label for non-numeric episode names; cards format it as "updated to" without an episode suffix. */
  update_label?: string;
  duration?: string;
  hot: number;
  like_count: number;
  collect_count: number;
  comment_count: number;
  is_finished: boolean;
  is_original: number;
  is_hot?: number | boolean;
  created_at?: string;
  last_ep_at?: number;
  new_at?: number;
  author?: Author;
};

export type Pagination = { page: number; pages: number; size: number; total: number };
export type Paged<T> = { items: T[]; pagination: Pagination };

export type Episode = { ep_num: number; title: string; duration: number; status: number };

export type Detail = {
  /** Stable series identifier within this source; preserve large IDs as strings. */
  series_id?: string;
  season?: number;
  seasons?: VideoCard[];
  id: number;
  title: string;
  description: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  tag_links?: { name: string; url: string }[];
  score: number;
  episode_count: number;
  total_episodes: number;
  /** Optional latest-episode display label for non-numeric episode names; cards format it as "updated to" without an episode suffix. */
  update_label?: string;
  episodes: Episode[];
  counts: { collect: number; comment: number; hot: number; like: number };
  comment_count?: number | string;
  author: Author & { is_following?: boolean; following?: number; like_count?: number };
  interaction?: { collected: boolean; liked: boolean; liked_ep?: number };
  video_url?: string;
  video_url_hevc?: string;
  is_finished: boolean;
  is_original: number;
  video_type?: number;
  duration?: number;
  created_at?: string;
  updated_at?: string;
  last_ep_at?: number;
  tracking_episodes?: Record<string, { video_id?: string | number }>;
};

export type PlayHeaders = {
  Referer?: string;
  "User-Agent"?: string;
  Origin?: string;
};

export type PlayQuality = {
  id: string;
  label: string;
  url: string;
  isAuto?: boolean;
  default?: boolean;
  width?: number;
  height?: number;
  bandwidth?: number;
  badge?: string;
};

export type SourcePlaybackCapabilities = {
  hls: boolean;
  mp4: boolean;
  flv?: boolean;
  subtitles: boolean;
  qualities?: boolean;
  danmaku?: boolean;
};

export type DanmakuItem = {
  /** Timestamp in seconds (`>= 0`). */
  t: number;
  /** Display mode: `1` = scroll, `4` = bottom fixed, `5` = top fixed. */
  m: 1 | 4 | 5;
  /** 24-bit RGB color (`0x000000..=0xFFFFFF`). */
  c: number;
  text: string;
};

export type PlayDanmakuSource =
  | string
  | DanmakuItem[]
  | { url?: string; headers?: PlayHeaders; items?: DanmakuItem[] };

export type DanmakuServer = {
  id: string;
  name: string;
  url: string;
  token?: string;
  allowLocalHttp: boolean;
  enabled: boolean;
};

export type DanmakuServerTestResult = {
  ok: boolean;
  latencyMs: number;
  message?: string | null;
};

export type DanmakuAnimeOption = {
  animeId: string;
  animeTitle: string;
  episodeCount: number;
  typeDescription?: string | null;
};

export type DanmakuEpisodeOption = {
  episodeId: string;
  episodeTitle: string;
  episodeNumber?: number | null;
};

export type DanmakuMatchResult = {
  matched: boolean;
  animeId?: string | null;
  animeTitle?: string | null;
  episodeId?: string | null;
  episodeTitle?: string | null;
  episodes: DanmakuEpisodeOption[];
};

export type DanmakuFetchResult = {
  items: DanmakuItem[];
  totalRaw: number;
};

export type PlayInfo = {
  id: number | string;
  /** Current endpoints use ep, older endpoints use ep_num. Both may be strings. */
  ep?: number | string;
  ep_num?: number | string;
  duration: number;
  isLive?: boolean;
  title: string;
  video_url: string;
  video_url_hevc?: string;
  streams?: { main?: string; hevc?: string; preview?: string };
  qualities?: PlayQuality[];
  headers?: PlayHeaders;
  danmaku?: PlayDanmakuSource;
};

export type RankItem = {
  rank: number;
  video_id: number;
  title: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  score: number;
  cate_name: string;
  episode_count: number;
  is_finished: boolean;
  metric_label: string;
  metric_value: number;
  metrics: { collect: number; comment: number; like: number; play: number };
};

export type Comment = {
  id: number;
  user_id: number;
  nickname: string;
  avatar: string;
  avatar_color: string;
  text: string;
  time: string;
  created_at?: string;
  like_count: number;
  liked: boolean;
  reply_count: number;
  reply_id: number;
  reply_list?: Comment[];
  is_pinned?: boolean;
  ip_region?: string;
};

export type CommentPage = {
  ep: number;
  revision?: string;
  reset?: boolean;
  items: Comment[];
  pagination: Pagination;
};

export type Post = {
  id: number;
  title: string;
  desc?: string;
  content?: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  hot: number;
  video_url?: string;
  video_id?: number;
  author?: { id: number; name: string; avatar?: string; is_following?: boolean };
  counts?: { like: number; comment: number; collect: number; share?: number; hot?: number };
  comment_count?: number | string;
  created_at?: string | number;
  publish_time?: string | number;
  published_at?: string | number;
  updated_at?: string | number;
  time?: string | number;
};

export type TopicCard = {
  id: number;
  title: string;
  slug: string;
  cover: string;
  cover_fallbacks?: string[];
  intro?: string;
  video_count?: number;
};

export type TopicDetail = {
  topic: TopicCard;
  videos: Paged<VideoCard>;
  related?: TopicCard[];
};

export type TagItem = {
  id: number;
  name: string;
  slug: string;
  cate_id?: number;
  cate_name?: string;
  hot_score?: number;
  is_hot?: boolean;
  sort?: number;
  trend?: number;
  video_count?: number;
};

export type TagGroup = {
  code?: string;
  id?: number;
  name: string;
  sort?: number;
  tags: TagItem[];
};

/** 首页展示的热门标签列表；按视频源返回顺序展示。 */
export type HotTagItem = { name: string; slug: string };

/** 运行时视频分类（`categories()` 的 items 元素）；`id` 会作为 `category` 的 `cate` 传入。 */
export type SourceCategory = { id: string; name: string };

/** 搜索页热门影片榜；plays 保留视频源返回的展示文本。 */
export type HotSearchVideo = { video_id: number; title: string; plays: string };

export type PostCategory = { id: number; name: string; route: string; intro?: string; sort?: number };

export type UserProfile = {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
  avatar_color?: string;
  sign?: string;
  desc?: string;
  user_type?: string;
  counts?: Record<string, number>;
};

export type UserDirectory = { items: UserProfile[]; pagination?: Pagination; supported?: boolean };

export type User = {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
  avatar_color: string;
  sign?: string;
  desc?: string;
  user_type?: string;
  counts?: Record<string, number>;
  interactions?: AccountInteractions;
};

export type AccountInteractions = {
  like_video_ids?: number[];
  favorite_video_ids?: number[];
  follow_user_ids?: number[];
  like_video_episodes?: { video_id: number; ep: number }[];
  like_post_ids?: number[];
  favorite_post_ids?: number[];
};
export type AccountSnapshot = { user: User; interactions?: AccountInteractions; origin: string };
export type AccountIdentity = { expectedUserId: number; expectedOrigin: string; expectedSourceId?: string };
export type AccountHistoryItem = {
  id: number; video_id: number; target_type: "video"; last_ep: number; updated_at: string;
};
export type AccountHistoryPage = {
  items: AccountHistoryItem[];
  pagination: { page: number; pages: number; size: number; total: number };
};
