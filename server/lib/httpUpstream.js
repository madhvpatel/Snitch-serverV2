// Helpers for proxying the python-backend (Demucs/isolation) responses back
// through this server. Pure — pythonBaseUrl is passed in rather than closed over
// so the module has no config dependency.

export const buildPublicBaseUrl = (req) => `${req.protocol}://${req.get('host')}`;

// Rewrite an upstream python URL so the client fetches it through our /python
// proxy instead of hitting the python backend directly.
export const rewritePythonStemUrl = (req, upstreamUrl, pythonBaseUrl) => {
    if (!upstreamUrl) {
        return upstreamUrl;
    }

    return upstreamUrl.replace(pythonBaseUrl, `${buildPublicBaseUrl(req)}/python`);
};

// Stream an upstream fetch() response back to the client, preserving status and
// content-type.
export const sendUpstreamResponse = async (res, upstreamResponse) => {
    const contentType = upstreamResponse.headers.get('content-type');
    const payload = Buffer.from(await upstreamResponse.arrayBuffer());

    res.status(upstreamResponse.status);
    if (contentType) {
        res.type(contentType);
    }

    res.send(payload);
};
