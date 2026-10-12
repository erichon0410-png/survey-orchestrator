// Debug: check what URL Swagbucks lands on after navigation
import { withBidiClient } from './scripts/cdp_readonly.mjs';

const port = parseInt(process.argv[2] || '3013');

const result = await withBidiClient(port, {}, async bidi => {
  const targets = (await bidi.targets()).filter(t => t.context);
  console.log('Initial URLs:', JSON.stringify(targets.map(t => t.url)));
  
  if (targets.length > 0) {
    console.log('Navigating to swagbucks.com/surveys...');
    await bidi.navigate('https://www.swagbucks.com/surveys', targets[0].context);
    console.log('Waiting 12s for page load...');
    await new Promise(r => setTimeout(r, 12000));
  }
  
  const after = (await bidi.targets()).filter(t => t.context);
  for (const t of after) {
    let title = '';
    try { title = await bidi.evaluate('document.title', t.context); } catch(e) { title = '<error>'; }
    console.log(`FINAL URL: ${t.url} | Title: ${title}`);
  }
});
