process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ||= process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
process.env.UPLOAD_DIR ||= '/tmp/nexus-test-uploads';
process.env.QUEUE_SWEEP_INTERVAL_MS ||= '100000000'; // tests drive the sweeper explicitly
process.env.RATE_LIMIT_DISABLED ||= 'true';
