export interface CFEnv {
  DATABASE_URL?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  APP_URL?: string;
  MEDIA_SIGNING_SECRET?: string;
  /* Official Neon Object Storage S3-compatible env variables */
  AWS_ENDPOINT_URL_S3?: string;
  AWS_REGION?: string;
  NEON_STORAGE_BUCKET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  NEON_STORAGE_PUBLIC_BASE_URL?: string;
  /* Legacy aliases */
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
}

export interface CFContext {
  request: Request;
  env: CFEnv;
  params: Record<string, string | string[] | undefined>;
  next: () => Promise<Response>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface DbQueryResult<T = Record<string, any>> {
  rows: T[];
  rowCount: number;
}

export interface DbExecutor {
  query<T = Record<string, any>>(text: string, params?: unknown[]): Promise<DbQueryResult<T>>;
}
