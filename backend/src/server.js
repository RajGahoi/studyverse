import { config } from './config.js';
import { createApp } from './app.js';
import { aiMode } from './ai.js';

const { server } = createApp();
server.listen(config.port, () => {
  console.log(`StudyVerse backend listening on http://localhost:${config.port}  (AI: ${aiMode()})`);
});
