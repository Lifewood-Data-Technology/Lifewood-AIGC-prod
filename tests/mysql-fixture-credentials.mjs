import {randomBytes} from 'node:crypto';
import {derivePasswordHash} from '../db/password-kdf.ts';
// Hosted-mode authentication refuses the legacy demo-only SHA256 fallback.
// Give synthetic historical accounts real credentials; keep forced-password-change assertions intact.
export async function seedFixtureCredentials(connection,accounts){
 for(const account of accounts){
  if(!account.email.endsWith('@lifewood-aigc.demo'))throw Error('Unexpected fixture account domain');
  const [existing]=await connection.execute('SELECT email FROM account_credentials WHERE email=?',[account.email]);if(existing.length)continue;
  const salt=randomBytes(16),hash=await derivePasswordHash('lifewood-demo',salt,600000);
  await connection.execute('INSERT INTO account_credentials(email,password_hash,password_salt,iterations,updated_at) VALUES (?,?,?,?,?)',[account.email,hash,salt.toString('hex'),600000,new Date().toISOString()]);
 }
}
