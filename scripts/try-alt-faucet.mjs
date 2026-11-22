import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

const wallet = new PublicKey('J2zAbjrbGCzq2XwdL9t5piLjngyAmwtoias6Ziu6GoJG');
const endpoints = [
  'https://api.devnet.solana.com',
  'https://solana-devnet.publicnode.com',
  'https://rpc.ankr.com/solana_devnet',
];

for (const url of endpoints) {
  const conn = new Connection(url, 'confirmed');
  try {
    const bal = await conn.getBalance(wallet);
    console.log(url, 'balance:', bal / LAMPORTS_PER_SOL, 'SOL');
    if (bal >= 0.06 * LAMPORTS_PER_SOL) {
      console.log('ALREADY FUNDED');
      process.exit(0);
    }
    console.log(url, 'trying requestAirdrop(1 SOL)...');
    const sig = await conn.requestAirdrop(wallet, LAMPORTS_PER_SOL);
    console.log(url, 'airdrop sig:', sig);
    await conn.confirmTransaction(sig, 'confirmed');
    const bal2 = await conn.getBalance(wallet);
    console.log(url, 'new balance:', bal2 / LAMPORTS_PER_SOL, 'SOL');
    if (bal2 >= 0.06 * LAMPORTS_PER_SOL) {
      console.log('FUNDED via', url);
      process.exit(0);
    }
  } catch (e) {
    console.log(url, 'FAILED:', String(e?.message || e).slice(0, 300));
  }
}
console.log('NO ENDPOINT WORKED');
process.exit(1);
