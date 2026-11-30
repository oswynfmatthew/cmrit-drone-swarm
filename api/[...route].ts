// Route all Vercel API requests through the existing Express API handlers.
// Static frontend assets are built separately by Vite into dist/.
import app from '../server';

export default app;
