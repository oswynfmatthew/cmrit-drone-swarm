// Route all Vercel API requests through the existing Express API handlers.
// Static frontend assets are built separately by Vite into dist/.
export default async function handler(req: any, res: any) {
  try {
    const { default: app } = await import('../server');
    return app(req, res);
  } catch (error) {
    console.error('Failed to load the swarm API:', error);
    return res.status(500).json({ error: 'The swarm API could not start.' });
  }
}
