// ipv4 matches as ipv4-mapped ipv6
import { isIPv4, isIPv6 } from './ip.js';
import { codedError, errInvalidArgType, errInvalidArgValue, validatePort } from './errors.js';
import { validateInt32, validateObject, validateString, validateUint32 } from './validators.js';

const inspectCustom = Symbol.for('nodejs.util.inspect.custom');

const ipv4Number = address => address.split('.').reduce((n, part) => n * 256 + +part, 0);

// ipv4 as ::ffff:a.b.c.d
const addressBits = (address, family) => {
  if (family === 'ipv4') return 0xffff00000000n + BigInt(ipv4Number(address));
  const groups = half => half === '' ? [] : half.split(':').flatMap(group => {
    if (!group.includes('.')) return [ parseInt(group, 16) ];
    const n = ipv4Number(group);
    return [ n >>> 16, n & 0xffff ];
  });
  const [ head, tail = '' ] = address.split('%')[0].split('::');
  const before = groups(head), after = groups(tail);
  return [ ...before, ...new Array(8 - before.length - after.length).fill(0), ...after ].reduce((n, group) => n << 16n | BigInt(group), 0n);
};

const kBits = Symbol('kBits');

export class SocketAddress {
  #address;
  #port;
  #family;
  #flowlabel;

  constructor(options = {}) {
    validateObject(options, 'options');
    let family = options.family ?? 'ipv4';
    if (typeof family?.toLowerCase === 'function') family = family.toLowerCase();
    if (family !== 'ipv4' && family !== 'ipv6') throw errInvalidArgValue('options.family', options.family);
    const { address = family === 'ipv4' ? '127.0.0.1' : '::', port = 0, flowlabel = 0 } = options;
    validateString(address, 'options.address');
    validatePort(port, 'options.port');
    validateUint32(flowlabel, 'options.flowlabel');
    if (!(family === 'ipv4' ? isIPv4(address) : isIPv6(address))) throw codedError(Error, 'ERR_INVALID_ADDRESS', 'Invalid socket address');
    this.#address = address;
    this.#port = port | 0;
    this.#family = family;
    this.#flowlabel = flowlabel | 0;
    this[kBits] = addressBits(address, family);
  }

  static isSocketAddress(value) {
    return value instanceof SocketAddress;
  }

  static parse(input) {
    validateString(input, 'input');
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(input) ?? /^([^:[\]]+)(?::(\d+))?$/.exec(input);
    if (!match) return undefined;
    try {
      return new SocketAddress({ address: match[1], port: +(match[2] ?? 0), family: input[0] === '[' ? 'ipv6' : 'ipv4' });
    } catch {
      return undefined;
    }
  }

  get address() {
    return this.#address;
  }

  get port() {
    return this.#port;
  }

  get family() {
    return this.#family;
  }

  get flowlabel() {
    return this.#flowlabel;
  }

  toJSON() {
    return { address: this.#address, port: this.#port, family: this.#family, flowlabel: this.#flowlabel };
  }

  [inspectCustom](depth, options, inspect) {
    return `SocketAddress ${inspect(this.toJSON(), options)}`;
  }
}

const toSocketAddress = (address, family, name) => {
  if (address instanceof SocketAddress) return address;
  validateString(address, name);
  validateString(family, 'family');
  return new SocketAddress({ address, family });
};

const familyLabel = address => address.family === 'ipv4' ? 'IPv4' : 'IPv6';

export class BlockList {
  // newest first: [ text, match(bits) ]
  #rules = [];

  static isBlockList(value) {
    return value instanceof BlockList;
  }

  #add(text, match) {
    if (!this.#rules.some(rule => rule[0] === text)) this.#rules.unshift([ text, match ]);
  }

  addAddress(address, family = 'ipv4') {
    address = toSocketAddress(address, family, 'address');
    const bits = address[kBits];
    this.#add(`Address: ${familyLabel(address)} ${address.address}`, x => x === bits);
  }

  addRange(start, end, family = 'ipv4') {
    start = toSocketAddress(start, family, 'start');
    end = toSocketAddress(end, family, 'end');
    const from = start[kBits], to = end[kBits];
    if (from > to) throw errInvalidArgValue('start', start, 'must come before end');
    this.#add(`Range: ${familyLabel(start)} ${start.address}-${end.address}`, x => x >= from && x <= to);
  }

  addSubnet(network, prefix, family = 'ipv4') {
    network = toSocketAddress(network, family, 'network');
    validateInt32(prefix, 'prefix', 0, network.family === 'ipv4' ? 32 : 128);
    const shift = BigInt(128 - (network.family === 'ipv4' ? 96 + prefix : prefix)), bits = network[kBits] >> shift;
    this.#add(`Subnet: ${familyLabel(network)} ${network.address}/${prefix}`, x => x >> shift === bits);
  }

  check(address, family = 'ipv4') {
    if (!(address instanceof SocketAddress)) {
      validateString(address, 'address');
      validateString(family, 'family');
      try {
        address = new SocketAddress({ address, family });
      } catch {
        return false;
      }
    }
    return this.#rules.some(rule => rule[1](address[kBits]));
  }

  get rules() {
    return this.#rules.map(rule => rule[0]);
  }

  toJSON() {
    return this.rules;
  }

  fromJSON(data) {
    if (typeof data === 'string') data = JSON.parse(data);
    if (!Array.isArray(data) || data.some(x => typeof x !== 'string')) throw errInvalidArgType('data', [ 'string', 'string[]' ], data);
    for (const rule of data.toReversed()) {
      const [ , kind, version, value ] = /^(Address|Range|Subnet): IPv([46]) (.+)$/.exec(rule) ?? [];
      const family = `ipv${version}`;
      if (kind === 'Address') this.addAddress(value, family);
        else if (kind === 'Range') this.addRange(...value.split('-'), family);
        else if (kind === 'Subnet') this.addSubnet(value.slice(0, value.lastIndexOf('/')), +value.slice(value.lastIndexOf('/') + 1), family);
    }
  }

  [inspectCustom](depth, options, inspect) {
    return `BlockList ${inspect({ rules: this.rules }, options)}`;
  }
}

export const validateBlockList = (list, name) => {
  if (list && !(list instanceof BlockList)) throw errInvalidArgType(name, 'net.BlockList', list);
  return list;
};
