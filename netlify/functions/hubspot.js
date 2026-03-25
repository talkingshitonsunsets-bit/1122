// Netlify serverless function — proxies HubSpot API calls server-side
// Bypasses CORS completely since this runs on Netlify's servers

exports.handler = async (event) => {
  const path = event.path.replace('/.netlify/functions/hubspot', '');
  const qs   = event.queryStringParameters 
    ? '?' + new URLSearchParams(event.queryStringParameters).toString() 
    : '';
  const url  = `https://api.hubapi.com${path}${qs}`;

  const authHeader = event.headers['authorization'] || event.headers['Authorization'];
  if (!authHeader) {
    return { statusCode: 401, body: JSON.stringify({ error: 'No authorization header' }) };
  }

  try {
    const res = await fetch(url, {
      method: event.httpMethod,
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json',
      },
      body: event.body || undefined,
    });

    const body = await res.text();
    return {
      statusCode: res.status,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body,
    };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
  }
};
