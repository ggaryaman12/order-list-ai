import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

const cwd = process.cwd();
const candidates = [
  path.resolve(cwd, '.env.local'),
  path.resolve(cwd, '.env')
];

for (const filePath of candidates) {
  if (fs.existsSync(filePath)) {
    dotenv.config({ path: filePath, override: false });
  }
}
