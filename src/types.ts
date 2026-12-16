export interface AnnotationItem {
  id: number;
  entry_id: number;
  annotator_schema_version?: string;
  quote: string;
  text?: string;
  color?: string;
  ranges?: any[];
  target?: any;
  created_at: string;
  updated_at: string;
  user?: string;
}

export interface Env {
  DB: D1Database;
  AUTH_TOKEN?: string;
  CLIENT_SECRET?: string;
  USERNAME?: string;
  APP_NAME?: string;
  JWT_SECRET?: string;
  READ_TOKEN?: string;
  EPUB_MAX_IMAGES?: string | number;
}

export interface ArticleBookmark {
  quote: string;
  prefix?: string;
  position?: number;
  progress?: number;
  updated_at: string;
}

export interface TagItem {
  id: number;
  label: string;
  slug: string;
  entry_count?: number;
}

export interface EntryRow {
  id: number;
  url: string | null;
  hashed_url?: string | null;
  title: string | null;
  content: string | null;
  preview_picture: string | null;
  domain_name: string | null;
  reading_time: number | null;
  language: string | null;
  author?: string | null;
  is_archived: number;
  is_starred: number;
  created_at: string;
  updated_at: string;
  published_at?: string | null;
  revision?: number;
  content_revision?: number;
  bookmark?: string | null;
  reading_progress?: number;
  tags?: TagItem[];
  annotations?: AnnotationItem[];
}

export interface WallabagEntry {
  id: number;
  title: string;
  url: string;
  hashed_url: string | null;
  given_url: string | null;
  hashed_given_url: string | null;
  content: string;
  is_archived: number;
  archived_at: string | null;
  is_starred: number;
  starred_at: string | null;
  user_name: string;
  user_email: string;
  user_id: number;
  tags: Array<{ id: number; label: string; slug: string }>;
  is_public: boolean;
  uid: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  published_by: string[];
  author?: string | null;
  reading_time: number;
  domain_name: string;
  preview_picture: string | null;
  language: string;
  mimetype?: string;
  text?: string;
  annotations?: any[];
  bookmark?: ArticleBookmark | null;
  reading_progress?: number;
  origin_url?: string | null;
  revision?: number;
  content_revision?: number;
}

export interface ApiTokenRow {
  id: number;
  token_hash?: string;
  token_prefix: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}
