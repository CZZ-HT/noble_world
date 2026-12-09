import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

// Operator-configured local reports, never a path supplied by an HTTP client.
export function loadTechnicalReviews(path) {
  if(!path)return [];
  const entries=JSON.parse(readFileSync(path,'utf8'));
  return entries.map(entry=>{
    const report=readFileSync(resolve(entry.reportPath),'utf8');
    const reportHash=createHash('sha256').update(report).digest('hex');
    if(reportHash!==entry.reportHash)throw new Error('独立报告哈希不匹配');
    return {...entry,report};
  });
}
