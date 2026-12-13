// MAIN world content script (see manifest.json): runs injectedCode in the page
// itself, at document_start, before any page script.
//
const PostRPC = require('../common/post-rpc');
const injectedCode = require('./injected');

injectedCode(PostRPC);