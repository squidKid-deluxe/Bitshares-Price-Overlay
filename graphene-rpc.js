/*
 * Provides a hook to a bitshares node and returns human-readable data
 */
class GrapheneRPC {
    /**
     * @param {string} url - WebSocket URL
     * @param {number} [timeout=10000] - Timeout for the connection handshake in ms
     * @param {boolean} [autoPing=true] - Whether to automatically ping the node
     */
    constructor(url, timeout = 10000, autoPing = true) {
        this.url = url;
        this.ws = null;
        this.connected = false;
        this.requestId = 1;
        this.queue = [];
        this.timeout = timeout;
        this.autoPing = autoPing;
        this.pingInterval = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 10;
        this.reconnectDelay = 1000; // Start with 1 second delay
        this.lastPingTime = 0;
        this.pingLatency = 0;
        this.connectionPromise = null;
        
        // Start connection process
        this.connect();
    }

    /**
     * Attempt to connect and return a Promise that resolves on open, rejects on timeout
     * @returns {Promise<void>}
     */
    connect() {
        if (this.connectionPromise) {
            return this.connectionPromise;
        }

        this.connectionPromise = new Promise((resolve, reject) => {
            // Clean up existing connection
            if (this.ws) {
                this.ws.close();
                this.stopPing();
            }

            this.ws = new WebSocket(this.url);

            const timer = setTimeout(() => {
                if (!this.connected) {
                    this.ws.close();
                    this.connectionPromise = null;
                    this.handleConnectionError(new Error(`Connection timeout after ${this.timeout} ms`));
                    reject(new Error(`GrapheneRPC: Connection timeout after ${this.timeout} ms`));
                }
            }, this.timeout);

            this.ws.onopen = () => {
                clearTimeout(timer);
                this.connected = true;
                this.reconnectAttempts = 0;
                this.reconnectDelay = 1000;
                this.lastPingTime = Date.now();

                // Send queued messages
                const failedMessages = [];
                while (this.queue.length) {
                    const msg = this.queue.shift();
                    try {
                        this.ws.send(msg);
                    } catch (sendError) {
                        failedMessages.push(msg);
                    }
                }
                // Re-queue failed messages for retry
                this.queue.unshift(...failedMessages);
                
                // Start auto-ping if enabled
                if (this.autoPing) {
                    this.startPing();
                }
                
                resolve();
                console.log(`✅ Connected to ${this.url}`);
            };

            this.ws.onclose = (event) => {
                this.handleConnectionClose(event);
            };

            this.ws.onerror = (err) => {
                clearTimeout(timer);
                this.connectionPromise = null;
                this.handleConnectionError(err);
                reject(new Error(`GrapheneRPC: WebSocket error: ${err.message || err}`));
            };

            this.ws.onmessage = (event) => {
                try {
                    const response = JSON.parse(event.data);
                    // Handle ping responses specially
                    if (response.method === "ping") {
                        this.pingLatency = Date.now() - this.lastPingTime;
                        return;
                    }
                    // Standard message handling will be done by individual queries
                } catch (e) {
                    console.error('Error parsing message:', e);
                }
            };
        });

        return this.connectionPromise;
    }

    /**
     * Start automatic ping every 30 seconds
     */
    startPing() {
        this.stopPing();
        
        this.pingInterval = setInterval(async () => {
            if (!this.connected || this.ws.readyState !== WebSocket.OPEN) {
                this.stopPing();
                return;
            }

            try {
                // Record ping start time locally
                const pingStart = Date.now();
                this.lastPingTime = pingStart;
                
                // Ping with get_objects for dynamic global properties (2.8.0)
                await this.getObjects(["2.8.0"]);
                
                // Update latency
                this.pingLatency = Date.now() - pingStart;
                console.log(`🏓 Ping successful to ${this.url} - Latency: ${this.pingLatency}ms`);
                
            } catch (error) {
                console.error(`❌ Ping failed to ${this.url}:`, error.message);
                this.handleConnectionError(error);
            }
        }, 30000);
    }

    /**
     * Stop automatic ping
     */
    stopPing() {
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
    }

    /**
     * Handle connection close events
     * @param {CloseEvent} event
     */
    handleConnectionClose(event) {
        this.connected = false;
        this.stopPing();
        
        console.log(`🔌 Connection closed to ${this.url}: code ${event.code}, reason: ${event.reason}`);
        
        // Attempt to reconnect if this was unexpected
        if (event.code !== 1000) { // 1000 = normal closure
            this.attemptReconnect();
        }
    }

    /**
     * Handle connection error events
     * @param {Error} error
     */
    handleConnectionError(error) {
        this.connected = false;
        this.stopPing();
        
        console.error(`❌ Connection error to ${this.url}:`, error.message);
        this.attemptReconnect();
    }

    /**
     * Attempt to reconnect with exponential backoff
     */
    attemptReconnect() {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            console.error(`🚫 Max reconnect attempts reached for ${this.url}`);
            return;
        }

        this.reconnectAttempts++;
        const delay = this.reconnectDelay * this.reconnectAttempts;
        
        console.log(`🔄 Attempting reconnect ${this.reconnectAttempts}/${this.maxReconnectAttempts} to ${this.url} in ${delay}ms`);
        
        setTimeout(() => {
            this.connectionPromise = null;
            this.connect().catch(() => {
                // If reconnect fails, it will attempt again automatically
            });
        }, delay);
    }

    /**
     * Close the connection permanently
     */
    close() {
        this.stopPing();
        if (this.ws) {
            this.ws.close();
        }
        this.connected = false;
        this.connectionPromise = null;
    }

    query(api, params) {
        return new Promise((resolve, reject) => {
            if (!this.connected || this.ws.readyState !== WebSocket.OPEN) {
                reject(new Error("Not connected to node"));
                return;
            }

            const requestId = this.requestId++;
            const payload = JSON.stringify({
                method: "call",
                params: [api, ...params],
                jsonrpc: "2.0",
                id: requestId,
            });

            let timeoutId = null;
            let settled = false;

            const cleanup = () => {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                    timeoutId = null;
                }
                this.ws.removeEventListener("message", listener);
            };

            const listener = (event) => {
                try {
                    const response = JSON.parse(event.data);
                    if (response.id === requestId) {
                        if (settled) return;
                        settled = true;
                        cleanup();
                        if ("result" in response) {
                            resolve(response.result);
                        } else {
                            reject(response.error || new Error("RPC call failed"));
                        }
                    }
                } catch (parseError) {
                    if (!settled) {
                        settled = true;
                        cleanup();
                        reject(parseError);
                    }
                }
            };

            this.ws.addEventListener("message", listener);

            // Set timeout for this specific request
            timeoutId = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    cleanup();
                    reject(new Error("Request timeout"));
                }
            }, this.timeout);

            this.ws.send(payload);
        });
    }

    precision(number, places) {
        return parseFloat(number).toFixed(places);
    }

    /**
     * Return data about objects in 1.7.x, 2.4.x, 1.3.x, etc. format.
     */

    /**
     * Batch get_objects with automatic chunking for >90 ids
     * @param {string[]} objectIds 
     * @param {Object} [options]
     * @param {boolean} [options.strict] - reject when a chunk fails instead of returning a partial map
     * @returns {Promise<Object>} map of objectId -> object
     */
    async getObjects(objectIds, options) {
        const results = [];
        const resultMap = {};
        let firstError = null;

        for (let i = 0; i < objectIds.length; i += 90) {
            const chunk = objectIds.slice(i, i + 90);
            try {
                const chunkResult = await this.query("database", ["get_objects", [chunk]]);
                chunk.forEach((id, idx) => {
                    if (idx < chunkResult.length && chunkResult[idx] !== null) {
                        resultMap[id] = chunkResult[idx];
                        results.push(chunkResult[idx]);
                    }
                });
            } catch (error) {
                console.error(`Error fetching objects chunk:`, error);
                if (!firstError) firstError = error;
                // Continue with other chunks
            }
        }

        if (options && options.strict && firstError) {
            throw new Error(`Failed to fetch objects chunk: ${firstError.message || firstError}`);
        }

        return resultMap;
    }
    async getObjectsByName(objectNames) {
        const results = [];
        const resultMap = {};

        for (let i = 0; i < objectNames.length; i += 90) {
            const chunk = objectNames.slice(i, i + 90);
            try {
                const chunkResult = await this.query("database", ["lookup_asset_symbols", [chunk]]);
                chunk.forEach((id, idx) => {
                    if (idx < chunkResult.length && chunkResult[idx] !== null) {
                        resultMap[id] = chunkResult[idx];
                        results.push(chunkResult[idx]);
                    }
                });
            } catch (error) {
                console.error(`Error fetching objects chunk:`, error);
                // Continue with other chunks
            }
        }

        return resultMap;
    }


    /**
     * Fetches account balances for specified asset IDs.
     * Uses: cache.account_name
     */
    async rpcAccountBalances(cache, assetIds, assetPrecisions) {
        const ids = [...assetIds];
        const precs = [...assetPrecisions];
        if (!ids.includes("1.3.0")) {
            ids.push("1.3.0");
            precs.push(5);
        }
        // Guard against undefined IDs (cache not fully resolved)
        for (const id of ids) {
            if (id === undefined || id === null) {
                throw new Error("rpcAccountBalances: undefined asset ID in cache");
            }
        }
        if (!cache.account_name) {
            throw new Error("rpcAccountBalances: account_name is not set");
        }
        const ret = await this.query("database", ["get_named_account_balances", [cache.account_name, ids]]);
        const balances = Object.fromEntries(ids.map(id => [id, 0]));
        for (let i = 0; i < ids.length; i++) {
            for (const balance of ret) {
                if (balance.asset_id === ids[i]) {
                    balances[ids[i]] += parseFloat(balance.amount) / Math.pow(10, precs[i]);
                }
            }
        }
        return balances;
    }

    /**
     * Retrieves recent trade history between 'now' and 'then'.
     * Uses: cache.currency, cache.asset, cache.asset_precision
     */
    async rpcMarketHistory(cache, now, then, depth = 100) {
        const tradeHistory = await this.query("database", ["get_trade_history", [cache.currency, cache.asset, now, then, depth]]);
        if (!tradeHistory || tradeHistory.length === 0) return [];
        const history = tradeHistory.map(value => {
            const unix = Math.floor(new Date(value.date).getTime() / 1000);
            const price = this.precision(value.price, 16);
            if (parseFloat(price) === 0) return null;  // skip zero-price entries
            const amount = this.precision(value.amount, cache.asset_precision);
            return [unix, price, amount];
        }).filter(x => x !== null);
        return history;
    }

    /**
     * Looks up asset symbols and precisions.
     * Uses: cache.asset, cache.currency
     */
    async rpcLookupAssetSymbols(cache) {
        const ret = await this.query("database", ["lookup_asset_symbols", [
            [cache.asset, cache.currency]
        ]]);
        if (!ret[0] || !ret[1]) {
            throw new Error("lookup_asset_symbols returned null — symbols: " + cache.asset + ", " + cache.currency);
        }
        return [ret[0].id, ret[0].precision, ret[1].id, ret[1].precision];
    }

    /**
     * Checks recent blocks' timestamp to compute latency.
     * Uses: storage.mean_ping
     */
    async rpcBlockLatency(storage) {
        const dgp = await this.query("database", ["get_dynamic_global_properties", []]);
        const blocktime = new Date(dgp.time).getTime() / 1000;
        const latency = Math.max(0, Math.min(9.999, (Date.now() / 1000) - blocktime));
        const max = Math.min(9.999, 3 + 3 * storage.mean_ping);
        if (latency > max) throw new Error("stale blocktime " + latency.toFixed(2));
        return [latency, max, Math.floor(blocktime)];
    }

    /**
     * Looks up account info by name.
     * Uses: cache.account_name
     */
    async rpcLookupAccounts(cache) {
        const ret = await this.query("database", ["lookup_accounts", [cache.account_name, 1]]);
        return ret[0][1];
    }

    /**
     * Pings chain and checks response time and ID.
     * Uses: storage.mean_ping
     */
    async rpcPingLatency(storage, expectedChainId) {
        const start = Date.now() / 1000;
        const chainId = await this.query("database", ["get_chain_id", []]);
        const latency = Math.min(9.999, (Date.now() / 1000) - start);
        const max = Math.min(2, 2 * storage.mean_ping);
        if (chainId !== expectedChainId) throw new Error("chain_id != ID");
        if (latency > max) throw new Error("slow ping", latency);
        return [latency, max];
    }

    /**
     * Retrieves current order book data up to specified depth.
     * Uses: cache.currency, cache.asset, cache.asset_precision
     */
    async rpcBook(cache, depth = 100) {
        const offset = depth > 50 ? depth - 50 : 0;
        const first = Math.min(depth, 50);
        let orderBook;
        if (offset > 0) {
            const [firstCall, secondCall] = await Promise.all([
                this.query("database", ["get_order_book", [cache.currency, cache.asset, first]]),
                this.query("database", ["get_order_book", [cache.currency, cache.asset, offset, first]])
            ]);
            orderBook = {
                asks: firstCall.asks.concat(secondCall.asks),
                bids: firstCall.bids.concat(secondCall.bids)
            };
        } else {
            orderBook = await this.query("database", ["get_order_book", [cache.currency, cache.asset, first]]);
        }
        const askp = [],
            bidp = [],
            askv = [],
            bidv = [];
        for (const ask of orderBook.asks) {
            const price = this.precision(ask.price, 16);
            if (parseFloat(price) === 0) throw new Error("zero price in asks");
            const volume = this.precision(ask.quote, cache.asset_precision);
            askp.push(price);
            askv.push(volume);
        }
        for (const bid of orderBook.bids) {
            const price = this.precision(bid.price, 16);
            if (parseFloat(price) === 0) throw new Error("zero price in bids");
            const volume = this.precision(bid.quote, cache.asset_precision);
            bidp.push(price);
            bidv.push(volume);
        }
        if (parseFloat(bidp[0]) >= parseFloat(askp[0])) throw new Error("mismatched orderbook");
        return [askp, bidp, askv, bidv];
    }

    /**
     * Retrieves and processes open limit orders.
     * Uses: cache.account_name, cache.currency_id, cache.asset_id, 
     *       cache.currency_precision, cache.asset_precision, cache.pair
     */
    async rpcOpenOrders(cache) {
        const ret = await this.query("database", ["get_full_accounts", [
            [cache.account_name], false
        ]]);
        if (!ret || !ret[0] || !ret[0][1]) {
            return [];
        }
        const limitOrders = ret[0][1].limit_orders || [];
        const orders = [];

        for (const order of limitOrders) {
            const baseId = order.sell_price.base.asset_id;
            const quoteId = order.sell_price.quote.asset_id;
            if ([cache.currency_id, cache.asset_id].includes(baseId) && [cache.currency_id, cache.asset_id].includes(quoteId)) {
                let amount = parseFloat(order.for_sale);
                let baseAmount = parseFloat(order.sell_price.base.amount);
                let quoteAmount = parseFloat(order.sell_price.quote.amount);

                const basePrecision = baseId === cache.currency_id ? cache.currency_precision : cache.asset_precision;
                const quotePrecision = baseId === cache.currency_id ? cache.asset_precision : cache.currency_precision;

                baseAmount /= Math.pow(10, basePrecision);
                quoteAmount /= Math.pow(10, quotePrecision);

                let orderType, price;
                if (baseId === cache.asset_id) {
                    orderType = "sell";
                    price = quoteAmount / baseAmount;
                    amount = amount / Math.pow(10, basePrecision);
                } else {
                    orderType = "buy";
                    price = baseAmount / quoteAmount;
                    amount = (amount / Math.pow(10, basePrecision)) / price;
                }

                orders.push({
                    orderNumber: order.id,
                    orderType,
                    market: cache.pair,
                    amount: this.precision(amount, cache.asset_precision),
                    price: this.precision(price, 16),
                });
            }
        }
        return orders.sort((a, b) => parseFloat(a.price) - parseFloat(b.price));
    }

    /**
     * Retrieves the latest market price.
     * Uses: cache.currency, cache.asset
     */
    async rpcLast(cache) {
        const ticker = await this.query("database", ["get_ticker", [cache.currency, cache.asset, false]]);
        const last = this.precision(ticker.latest, 16);
        if (parseFloat(last) === 0) throw new Error("zero price last");
        return last;
    }
}

/*
 * Async-safe GrapheneRPCPool that handles concurrent requests properly
 * - Only one connection attempt at a time
 - Queues requests while connecting/failover
 * - Safe state management with promises
 * - Proper error handling for all queued requests
 */
class GrapheneRPCPool {
    /**
     * @param {Object} [options] - Configuration options
     * @param {string[]} [options.nodes] - Array of node URLs to use
     * @param {number} [options.maxRetries=3] - Maximum number of retries per method call
     * @param {number} [options.timeoutMs=3000] - Timeout per individual request in milliseconds
     * @param {number} [options.failoverDelay=1000] - Delay between failover attempts in ms
     */
    constructor(options = {}) {
        const defaultNodes = [
            "wss://api.bts.mobi/wss",
            "wss://api.61bts.com/ws",
            "wss://api.dex.trading/ws",
            "wss://api.btslebin.com/ws",
            "wss://bitsharesapi.loclx.io",
            "wss://cloud.xbts.io/ws",
            "wss://node.xbts.io/wss",
            "wss://public.xbts.io/ws",
            "wss://dex.iobanker.com/ws",
            "wss://eu.nodes.bitshares.ws/ws",
            "wss://btsws.roelandp.nl/ws",
            "wss://api.bitshares.dev/wss",
            "wss://newyork.bitshares.im/wss",
            "wss://asia.nodes.bitshares.ws/wss",
            "wss://bts.open.icowallet.net/ws"
        ];

        this.nodes = options.nodes || defaultNodes;
        this.maxRetries = options.maxRetries || 3;
        this.timeoutMs = options.timeoutMs || 3000;
        this.failoverDelay = options.failoverDelay || 1000;
        this.currentNodeIndex = 0;
        this.activeInstance = null;
        this.chainId = null;
        this.meanPing = 0.1;
        this.lastFailoverTime = 0;
        this.failoverDebounceMs = options.failoverDebounceMs || 5000; // Minimum ms between failovers
        this.connectionTime = 0; // Track when we connected
        
        // Async-safe state management
        this.connectionLock = null; // Promise that resolves when connection is ready
        this.connectionQueue = [];  // Queue for requests waiting for connection
        this.isConnecting = false;  // Flag to prevent multiple connection attempts
        
        // Node health tracking
        this.nodeHealth = new Map();
        this.nodes.forEach(url => {
            this.nodeHealth.set(url, {
                lastAttempted: 0,
                errorCount: 0,
                lastSuccess: 0,
                latency: Infinity,
                consecutiveFailures: 0
            });
        });

        // Set up proxy to handle method calls
        return new Proxy(this, {
            get: (target, prop, receiver) => {
                if (typeof target[prop] !== "undefined") return Reflect.get(target, prop, receiver);

                // Create a wrapper for instance method calls
                return async(...args) => {
                    return await target._callWithFailover(prop, args);
                };
            }
        });
    }

    /**
     * Get or create the active RPC instance - async-safe
     * @returns {Promise<GrapheneRPC>} Active RPC instance
     */
    async getActiveInstance() {
        // If we have a healthy connection, return it
        if (this.activeInstance && this.activeInstance.connected) {
            return this.activeInstance;
        }

        // If already connecting, wait for the connection to complete
        if (this.isConnecting) {
            if (!this.connectionLock) {
                this.connectionLock = this._createConnectionLock();
            }
            await this.connectionLock;
            return this.activeInstance;
        }

        // Start connection process
        return this._connectWithLock();
    }

    /**
     * Create a connection lock promise
     * @returns {Promise<void>}
     */
    _createConnectionLock() {
        return new Promise((resolve, reject) => {
            this.connectionQueue.push({ resolve, reject });
        });
    }

    /**
     * Connect with proper locking - only one connection attempt at a time
     * @returns {Promise<GrapheneRPC>}
     */
    async _connectWithLock() {
        if (this.isConnecting) {
            return this.getActiveInstance();
        }

        this.isConnecting = true;
        this.connectionLock = this._createConnectionLock();

        try {
            const instance = await this._connectToNextNodeInternal();
            this._resolveConnectionQueue(instance);
            return instance;
        } catch (error) {
            this._rejectConnectionQueue(error);
            throw error;
        } finally {
            this.isConnecting = false;
            this.connectionLock = null;
        }
    }

    /**
     * Internal connection method (not async-safe by itself)
     * @returns {Promise<GrapheneRPC>}
     */
    async _connectToNextNodeInternal() {
        if (this.activeInstance) {
            this.activeInstance.close();
            this.activeInstance = null;
        }

        const maxAttempts = this.nodes.length;
        let attempts = 0;
        let lastError;

        while (attempts < maxAttempts) {
            const nodeUrl = this.nodes[this.currentNodeIndex];
            const health = this.nodeHealth.get(nodeUrl);
            
            console.log(`🔄 Attempting to connect to node ${this.currentNodeIndex + 1}/${this.nodes.length}: ${nodeUrl}`);
            
            try {
                this.nodeHealth.set(nodeUrl, {
                    ...health,
                    lastAttempted: Date.now()
                });

                this.activeInstance = new GrapheneRPC(nodeUrl, 10000, true);
                
                // Wait for connection to establish
                await this.activeInstance.connectionPromise;
                
                this.nodeHealth.set(nodeUrl, {
                    ...health,
                    errorCount: 0,
                    consecutiveFailures: 0,
                    lastSuccess: Date.now(),
                    latency: this.activeInstance.pingLatency
                });
                
                this.connectionTime = Date.now();
                console.log(`✅ Successfully connected to ${nodeUrl}`);
                return this.activeInstance;
                
            } catch (error) {
                lastError = error;
                console.error(`❌ Failed to connect to ${nodeUrl}:`, error.message);
                
                this.nodeHealth.set(nodeUrl, {
                    ...health,
                    errorCount: (health.errorCount || 0) + 1,
                    consecutiveFailures: (health.consecutiveFailures || 0) + 1
                });
                
                this.currentNodeIndex = (this.currentNodeIndex + 1) % this.nodes.length;
                attempts++;
                
                if (attempts < maxAttempts) {
                    await new Promise(resolve => setTimeout(resolve, this.failoverDelay));
                }
            }
        }

        this.activeInstance = null;
        throw new Error(`Failed to connect to any node after ${maxAttempts} attempts. Last error: ${lastError?.message}`);
    }

    /**
     * Resolve all queued connection requests
     * @param {GrapheneRPC} instance
     */
    _resolveConnectionQueue(instance) {
        const queue = [...this.connectionQueue];
        this.connectionQueue = [];
        queue.forEach(({ resolve }) => resolve(instance));
    }

    /**
     * Reject all queued connection requests
     * @param {Error} error
     */
    _rejectConnectionQueue(error) {
        const queue = [...this.connectionQueue];
        this.connectionQueue = [];
        queue.forEach(({ reject }) => reject(error));
    }

    /**
     * Internal method to call a method with failover capability - async-safe
     * @param {string} method - Method name to call
     * @param {Array} args - Arguments to pass to the method
     */
    async _callWithFailover(method, args) {
        let lastError;
        let retryCount = 0;
        let currentInstance;

        while (retryCount < this.maxRetries) {
            try {
                // Get a stable instance reference for this attempt
                currentInstance = await this.getActiveInstance();
                
                if (!currentInstance || !currentInstance.connected) {
                    throw new Error('No active connection available');
                }

                const url = currentInstance.url;
                
                // Use longer timeout for initial requests after connection (warmup period)
                const timeSinceConnection = Date.now() - this.connectionTime;
                const isWarmup = timeSinceConnection < 5000; // First 5 seconds
                const effectiveTimeout = isWarmup ? Math.max(this.timeoutMs, 8000) : this.timeoutMs;
                
                // Execute the method with timeout
                const result = await Promise.race([
                    currentInstance[method](...args),
                    new Promise((_, reject) => 
                        setTimeout(() => reject(new Error(`RPC call timeout after ${effectiveTimeout}ms`)), effectiveTimeout)
                    )
                ]);
                
                // Mark node as healthy
                const health = this.nodeHealth.get(url) || {};
                this.nodeHealth.set(url, {
                    ...health,
                    consecutiveFailures: 0,
                    lastSuccess: Date.now()
                });
                
                return result;
                
            } catch (err) {
                lastError = err;
                retryCount++;
                
                // Check if this is a connection-related error
                // Note: RPC call timeouts alone don't trigger failover - we check if connection is actually dead
                const isConnectionError = 
                    err.message.includes('Not connected') || 
                    err.message.includes('Connection closed') ||
                    err.message.includes('WebSocket error') ||
                    err.message.includes('Connection timeout') ||
                    err.message.includes('failed to connect') ||
                    (err.message.includes('timeout') && currentInstance && !currentInstance.connected);
                
                console.error(`❌ Call failed on attempt ${retryCount} ${isConnectionError ? '(connection issue)' : ''}:`, err.message);
                
                if (isConnectionError) {
                    // Only trigger failover if this was the current instance
                    if (currentInstance === this.activeInstance) {
                        console.log(`🔄 Connection issue detected, triggering failover...`);
                        await this._triggerFailover(currentInstance);
                    }
                }
                
                if (retryCount < this.maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, this.failoverDelay * retryCount));
                }
            }
        }

        throw new Error(`RPC call failed after ${this.maxRetries} retries: ${lastError?.message || lastError}`);
    }

    /**
     * Trigger failover - async-safe
     * @param {GrapheneRPC} currentInstance - The instance that failed
     */
    async _triggerFailover(currentInstance) {
        // Only failover if this is still the active instance
        if (currentInstance !== this.activeInstance) {
            return;
        }

        // Prevent concurrent failovers
        if (this.isConnecting) {
            return;
        }

        // Debounce: don't failover if we just did one recently
        const timeSinceLastFailover = Date.now() - this.lastFailoverTime;
        if (timeSinceLastFailover < this.failoverDebounceMs) {
            console.log(`⏱️ Skipping failover - last failover was ${timeSinceLastFailover}ms ago (debounce: ${this.failoverDebounceMs}ms)`);
            return;
        }

        this.lastFailoverTime = Date.now();
        console.log('🔄 Starting failover process...');
        
        // Mark current node as failed
        if (currentInstance) {
            const url = currentInstance.url;
            const health = this.nodeHealth.get(url) || {};
            this.nodeHealth.set(url, {
                ...health,
                consecutiveFailures: (health.consecutiveFailures || 0) + 1,
                lastAttempted: Date.now()
            });
            
            // Rotate to next node
            this.currentNodeIndex = (this.currentNodeIndex + 1) % this.nodes.length;
        }

        // Close current connection
        if (this.activeInstance) {
            this.activeInstance.close();
            this.activeInstance = null;
        }

        // Attempt to connect to next node
        try {
            await this._connectWithLock();
            console.log('✅ Failover completed successfully');
        } catch (error) {
            console.error('❌ Failover failed:', error.message);
            throw error;
        }
    }

    /**
     * Close the current connection
     */
    close() {
        if (this.activeInstance) {
            this.activeInstance.close();
            this.activeInstance = null;
        }
        
        // Reject any pending connection requests
        if (this.connectionQueue.length > 0) {
            const error = new Error('Connection closed by user');
            this._rejectConnectionQueue(error);
        }
        
        this.isConnecting = false;
        this.connectionLock = null;
        this.connectionTime = 0;
        this.lastFailoverTime = 0;
        console.log('👋 Connection closed');
    }

    /**
     * Get current node status
     * @returns {Object} Status information about the current node
     */
    getNodeStatus() {
        if (!this.activeInstance) {
            return {
                connected: false,
                currentNode: this.currentNodeIndex,
                currentNodeUrl: this.nodes[this.currentNodeIndex],
                health: this.nodeHealth.get(this.nodes[this.currentNodeIndex]) || {},
                queuedRequests: this.connectionQueue.length
            };
        }

        const url = this.activeInstance.url;
        const health = this.nodeHealth.get(url) || {};
        return {
            connected: this.activeInstance.connected,
            currentNode: this.currentNodeIndex,
            currentNodeUrl: url,
            health: {
                ...health,
                pingLatency: this.activeInstance.pingLatency,
                reconnectAttempts: this.activeInstance.reconnectAttempts
            },
            queuedRequests: this.connectionQueue.length
        };
    }

    /**
     * Force switch to the next node - async-safe
     */
    async switchToNextNode() {
        if (this.isConnecting) {
            throw new Error('Cannot switch nodes while connection is in progress');
        }

        if (this.activeInstance) {
            this.activeInstance.close();
            this.activeInstance = null;
        }

        this.currentNodeIndex = (this.currentNodeIndex + 1) % this.nodes.length;
        return this._connectWithLock();
    }
}

// Export for use in browsers
if (typeof window !== 'undefined') {
    window.GrapheneRPC = GrapheneRPC;
    window.GrapheneRPCPool = GrapheneRPCPool;
}

// Export for use in Node and bundlers
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { GrapheneRPC, GrapheneRPCPool };
}
