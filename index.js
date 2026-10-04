import express from 'express';
import bodyParser from 'body-parser';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import code from './pair.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const __path = process.cwd();
const PORT = process.env.PORT || 8000;

// Note: EventEmitter.defaultMaxListeners cannot be accessed the same way in ESM.
// You may need to import 'events' and use it directly, or move this to your entry point.
import events from 'events';
events.EventEmitter.defaultMaxListeners = 500;

app.use('/code', code);

app.use('/pair', async (req, res) => {
  res.sendFile(`${__path}/pair.html`);
});

app.use('/', async (req, res) => {
  res.sendFile(`${__path}/main.html`);
});

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`
Don't Forget To Give Star ‼️

made By Marisel 

Server running on http://0.0.0.0:${PORT}`);
});

export default app;
