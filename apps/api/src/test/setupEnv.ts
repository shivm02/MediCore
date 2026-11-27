process.env.DATABASE_URL ??= 'postgres://unused';
process.env.REDIS_URL ??= 'redis://unused';
process.env.JWT_ACCESS_SECRET ??= 'a'.repeat(32);
process.env.JWT_REFRESH_SECRET ??= 'b'.repeat(32);
