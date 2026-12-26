import { Router } from 'express';
import { getOne } from '../db.js';
import { authenticate, signToken, verifyPassword } from '../auth.js';
import { parse, loginSchema } from '../validation.js';
import { unauthorized } from '../errors.js';

export const authRouter = Router();

authRouter.post('/login', (req, res, next) => {
  try {
    const { email, password } = parse(loginSchema, req.body);
    const actor = getOne('SELECT * FROM actors WHERE email = ?', email.toLowerCase());
    if (!actor || !verifyPassword(password, actor.password_hash)) {
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    res.json({ token: signToken(actor), actor: { id: actor.id, role: actor.role, name: actor.name } });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', authenticate, (req, res) => {
  res.json({ actor: req.actor });
});
