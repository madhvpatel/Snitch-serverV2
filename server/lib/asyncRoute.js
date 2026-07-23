// Per-route async error wrapper. Without it an async handler that rejects
// becomes an unhandledRejection; wrapping turns a storage/read failure into a
// clean 500 for that one request rather than a dangling connection. There is no
// global 4-arg error middleware — this is the error boundary for every route.
export const asyncRoute = (handler) => (req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
        console.error(`Unhandled route error ${req.method} ${req.path}:`, error.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Internal storage error', detail: error.message });
        }
    });
};
