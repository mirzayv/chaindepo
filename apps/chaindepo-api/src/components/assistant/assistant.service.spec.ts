import { of, throwError } from 'rxjs';

// the real services pull in ESM-only packages (uuid) that jest cannot load; the tests pass fakes anyway
jest.mock('../shipment/shipment.service', () => ({ ShipmentService: class {} }));
jest.mock('../tracking-event/tracking-event.service', () => ({ TrackingEventService: class {} }));
jest.mock('../member/member.service', () => ({ MemberService: class {} }));

import { AssistantService } from './assistant.service';
import { MemberType } from '../../libs/enums/member.enum';

/** Fake Gemini: returns the queued responses in order and records every request body. */
const fakeGemini = (responses: any[]) => {
	const bodies: any[] = [];
	const httpService = {
		post: jest.fn((_url: string, body: any) => {
			bodies.push(JSON.parse(JSON.stringify(body)));
			const next = responses.shift();
			return next instanceof Error ? throwError(() => next) : of({ data: next });
		}),
	};
	return { httpService, bodies };
};

const textReply = (text: string) => ({ candidates: [{ content: { role: 'model', parts: [{ text }] } }] });
const toolCall = (name: string, args: any) => ({
	candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] } }],
});

const SHIPMENT = {
	_id: 's1',
	shipmentTrackingCode: 'CD260115A1B2C3D4',
	shipmentTitle: 'Laptops',
	shipmentType: 'PARCEL',
	shipmentOrigin: 'Seoul',
	shipmentDestination: 'Busan',
	shipmentStatus: 'IN_TRANSIT',
	createdAt: new Date('2026-01-15T00:00:00Z'),
};

const makeService = (responses: any[]) => {
	const gemini = fakeGemini(responses);
	const shipmentService = {
		getShipmentByTrackingCode: jest.fn(async (code: string) => {
			if (code !== SHIPMENT.shipmentTrackingCode) throw new Error('not found');
			return SHIPMENT;
		}),
		getMyShipments: jest.fn(async () => ({ list: [SHIPMENT], metaCounter: [{ total: 1 }] })),
		getCarrierShipments: jest.fn(async () => ({ list: [], metaCounter: [] })),
	};
	const trackingEventService = {
		getTrackingEvents: jest.fn(async () => [
			{ eventStatus: 'PICKED_UP', eventLocation: 'Seoul', createdAt: new Date('2026-01-15T01:00:00Z') },
		]),
		verifyShipmentChain: jest.fn(async () => ({ valid: true })),
	};
	const memberService = {
		getCarriers: jest.fn(async () => ({ list: [{ memberNick: 'fastcargo', memberRank: 12, memberLikes: 3 }], metaCounter: [{ total: 1 }] })),
	};
	const service = new AssistantService(
		gemini.httpService as any,
		shipmentService as any,
		trackingEventService as any,
		memberService as any,
	);
	return { service, bodies: gemini.bodies, shipmentService, memberService };
};

const ask = (message: string) => ({ message, history: [] }) as any;

describe('AssistantService function calling', () => {
	beforeEach(() => {
		process.env.GEMINI_API_KEY = 'test-key';
		delete process.env.GEMINI_MODEL;
		delete process.env.GEMINI_FALLBACK_MODELS;
	});

	it('answers directly when the model needs no tool', async () => {
		const { service, bodies } = makeService([textReply('Hello! How can I help?')]);
		const answer = await service.askAssistant(null, null, '1.1.1.1', ask('hi'));
		expect(answer.reply).toBe('Hello! How can I help?');
		expect(bodies).toHaveLength(1);
	});

	it('runs get_shipment and sends the result back to the model', async () => {
		const { service, bodies } = makeService([
			toolCall('get_shipment', { tracking_code: 'cd260115a1b2c3d4' }),
			textReply('Your laptops are in transit from Seoul to Busan.'),
		]);
		const answer = await service.askAssistant(null, null, '1.1.1.2', ask('where is cd260115a1b2c3d4?'));
		expect(answer.reply).toBe('Your laptops are in transit from Seoul to Busan.');

		const second = bodies[1];
		const toolTurn = second.contents[second.contents.length - 1];
		const response = toolTurn.parts[0].functionResponse;
		expect(response.name).toBe('get_shipment');
		expect(response.response.status).toBe('IN_TRANSIT');
		expect(response.response.hashChainValid).toBe(true);
		// public data only
		expect(JSON.stringify(response.response)).not.toMatch(/memberId|phone|address/i);
	});

	it('rejects an invalid tracking code without touching the database', async () => {
		const { service, bodies, shipmentService } = makeService([
			toolCall('get_shipment', { tracking_code: '{"$ne":null}' }),
			textReply('That is not a valid code.'),
		]);
		await service.askAssistant(null, null, '1.1.1.3', ask('find this'));
		expect(shipmentService.getShipmentByTrackingCode).not.toHaveBeenCalled();
		expect(bodies[1].contents.at(-1).parts[0].functionResponse.response.error).toMatch(/not a valid/);
	});

	it('does not offer list_my_shipments to guests and refuses it if the model calls it anyway', async () => {
		const { service, bodies, shipmentService } = makeService([
			toolCall('list_my_shipments', {}),
			textReply('Please log in.'),
		]);
		await service.askAssistant(null, null, '1.1.1.4', ask('show my shipments'));
		const offered = bodies[0].tools[0].functionDeclarations.map((tool: any) => tool.name);
		expect(offered).not.toContain('list_my_shipments');
		expect(shipmentService.getMyShipments).not.toHaveBeenCalled();
		expect(bodies[1].contents.at(-1).parts[0].functionResponse.response.error).toMatch(/log in/);
	});

	it('lists only the asking member’s shipments, using the id from the token', async () => {
		const { service, bodies, shipmentService } = makeService([
			toolCall('list_my_shipments', { status: 'IN_TRANSIT', memberId: 'someone-else' }),
			textReply('You have 1 shipment in transit.'),
		]);
		const memberId = 'member-123' as any;
		await service.askAssistant(memberId, MemberType.USER, '1.1.1.5', ask('my shipments in transit?'));
		expect(bodies[0].tools[0].functionDeclarations.map((tool: any) => tool.name)).toContain('list_my_shipments');
		expect(shipmentService.getMyShipments).toHaveBeenCalledWith(memberId, expect.objectContaining({ search: { shipmentStatus: 'IN_TRANSIT' } }));
	});

	it('escapes the carrier name before it reaches the regex search', async () => {
		const { service, memberService } = makeService([toolCall('find_carriers', { name: 'fast.*' }), textReply('fastcargo')]);
		await service.askAssistant(null, null, '1.1.1.6', ask('carriers named fast.*'));
		const inquiry = (memberService.getCarriers.mock.calls[0] as any[])[1];
		expect(inquiry.search.text).toBe('fast\\.\\*');
		expect(inquiry.sort).toBe('memberRank');
	});

	it('stops calling tools after the round limit and forces a text answer', async () => {
		const loop = () => toolCall('find_carriers', {});
		const { service, bodies } = makeService([loop(), loop(), loop(), textReply('Here are the carriers.')]);
		const answer = await service.askAssistant(null, null, '1.1.1.7', ask('carriers'));
		expect(answer.reply).toBe('Here are the carriers.');
		expect(bodies).toHaveLength(4);
		expect(bodies[3].toolConfig.functionCallingConfig.mode).toBe('NONE');
	});

	it('falls back to the next model when the first one is overloaded', async () => {
		const overloaded = Object.assign(new Error('503'), { response: { status: 503 } });
		const { service, bodies } = makeService([overloaded, textReply('From the fallback model.')]);
		const answer = await service.askAssistant(null, null, '1.1.1.8', ask('hi'));
		expect(answer.reply).toBe('From the fallback model.');
		expect(bodies).toHaveLength(2);
	});
});
