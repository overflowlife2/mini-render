import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import {
  decrypt,
  encrypt,
  hashPassword,
  signJwt,
  verifyGithubSignature,
  verifyJwt,
  verifyPassword,
} from '../utils/crypto';

describe('crypto utils', () => {
  it('encrypts and decrypts secrets with AES-256-GCM', () => {
    const masterKey = 'super-secret-master-key-for-testing';
    const plaintext = 'postgresql://user:p@ss=w0rd!@postgres:5432/mr_app';
    const encrypted = encrypt(plaintext, masterKey);
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encrypted).not.toContain('p@ss=w0rd!');
    expect(decrypt(encrypted, masterKey)).toBe(plaintext);
  });

  it('fails decryption with wrong master key', () => {
    const encrypted = encrypt('secret-token', 'key-a');
    expect(() => decrypt(encrypted, 'key-b')).toThrow();
  });

  it('hashes and verifies passwords with scrypt', () => {
    const hash = hashPassword('CorrectHorseBattery99');
    expect(verifyPassword('CorrectHorseBattery99', hash)).toBe(true);
    expect(verifyPassword('WrongPassword', hash)).toBe(false);
  });

  it('signs and verifies JWT tokens and rejects expired or tampered tokens', () => {
    const secret = 'jwt-test-secret';
    const token = signJwt({ sub: 'u1', username: 'mitsuo', role: 'admin' }, secret, 60);
    const decoded = verifyJwt(token, secret);
    expect(decoded?.username).toBe('mitsuo');

    expect(verifyJwt(token, 'wrong-secret')).toBeNull();
    const expired = signJwt({ sub: 'u1', username: 'mitsuo', role: 'admin' }, secret, -5);
    expect(verifyJwt(expired, secret)).toBeNull();
  });

  it('verifies GitHub HMAC-SHA256 webhook signatures', () => {
    const body = Buffer.from('{"ref":"refs/heads/main"}', 'utf8');
    const secret = 'whsec_test_123';
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

    expect(verifyGithubSignature(body, sig, secret)).toBe(true);
    expect(verifyGithubSignature(body, 'sha256=deadbeef', secret)).toBe(false);
    expect(verifyGithubSignature(body, undefined, secret)).toBe(false);
  });

  it('scopes trimmed change-me- placeholder handling to SETUP_TOKEN so existing MASTER_KEY/JWT_SECRET remain intact', () => {
    const legacyKey = ' change-me-legacy-encrypted-key';
    const legacyJwt = ' change-me-legacy-jwt-secret';
    const ciphertext = encrypt('db-password-123', legacyKey);

    const cfg = loadConfig({
      NODE_ENV: 'production',
      MASTER_KEY: legacyKey,
      JWT_SECRET: legacyJwt,
      SETUP_TOKEN: ' change-me-setup-placeholder',
    });

    expect(cfg.masterKey).toBe(legacyKey);
    expect(cfg.jwtSecret).toBe(legacyJwt);
    expect(decrypt(ciphertext, cfg.masterKey)).toBe('db-password-123');
    expect(cfg.setupToken).toBe('');

    const placeholderCfg = loadConfig({
      NODE_ENV: 'production',
      MASTER_KEY: 'change-me-placeholder',
      JWT_SECRET: 'change-me-placeholder',
    });
    expect(placeholderCfg.masterKey).not.toBe('change-me-placeholder');
    expect(placeholderCfg.jwtSecret).not.toBe('change-me-placeholder');
  });
});
