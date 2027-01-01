import { Injectable, Logger } from '@nestjs/common';
import { QueryBus } from '@nestjs/cqrs';

import { XtlsApi } from '@remnawave/xtls-sdk';
import { InjectXtls } from '@remnawave/xtls-sdk-nestjs';

import { fail, ok, TResult } from '@common/types';
import { getSystemStats } from '@common/utils/get-system-stats';
import { ERRORS } from '@libs/contracts/constants';

import { GetTorrentBlockerReportsCountQuery } from '../_plugin/queries/get-torrent-blocker-reports-count';
import { MitaService } from '../mita/mita.service';
import { NaiveService } from '../naive/naive.service';
import { GetInterfaceStatsQuery } from '../network-stats/queries/get-interface-stats/get-interface-stats.query';
import { IGetUserOnlineStatusRequest } from './interfaces';
import {
    GetAllInboundsStatsResponseModel,
    GetAllOutboundsStatsResponseModel,
    GetCombinedStatsResponseModel,
    GetInboundStatsResponseModel,
    GetOutboundStatsResponseModel,
    GetSystemStatsResponseModel,
    GetUserIpListResponseModel,
    GetUserOnlineStatusResponseModel,
    GetUsersIpListResponseModel,
    GetUsersStatsResponseModel,
} from './models';

@Injectable()
export class StatsService {
    constructor(
        @InjectXtls() private readonly xtlsSdk: XtlsApi,
        private readonly queryBus: QueryBus,
        private readonly mitaService: MitaService,
        private readonly naiveService: NaiveService,
    ) {}
    private readonly logger = new Logger(StatsService.name);

    public async getUserOnlineStatus(
        body: IGetUserOnlineStatusRequest,
    ): Promise<TResult<GetUserOnlineStatusResponseModel>> {
        try {
            const naiveOnline = await this.naiveService.getActiveUsers().catch((): string[] => []);
            if (naiveOnline.includes(body.username))
                return ok(new GetUserOnlineStatusResponseModel(true));
            const response = await this.xtlsSdk.stats.getUserOnlineStatus(body.username);

            if (response.isOk && response.data) {
                return ok(new GetUserOnlineStatusResponseModel(response.data.online));
            }

            return ok(new GetUserOnlineStatusResponseModel(false));
        } catch (error) {
            this.logger.error(error);
            return {
                isOk: true,
                response: new GetUserOnlineStatusResponseModel(false),
            };
        }
    }

    public async getNativeProtocolHealth() {
        const [mieru, naive] = await Promise.all([
            this.mitaService.getProtocolHealth(),
            this.naiveService.getProtocolHealth(),
        ]);
        return { mieru, naive };
    }

    public async getSystemStats(): Promise<TResult<GetSystemStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getSysStats();

            if (!response.isOk || !response.data) {
                this.logger.warn(response);
                return fail(ERRORS.FAILED_TO_GET_SYSTEM_STATS);
            }

            const interfaceStats = await this.queryBus.execute(new GetInterfaceStatsQuery());
            const systemStats = getSystemStats();
            const reportsCount = await this.queryBus.execute(
                new GetTorrentBlockerReportsCountQuery(),
            );

            return {
                isOk: true,
                response: new GetSystemStatsResponseModel(
                    response.data,
                    {
                        torrentBlocker: {
                            reportsCount,
                        },
                    },
                    {
                        ...systemStats,
                        interface: interfaceStats,
                    },
                ),
            };
        } catch (error) {
            this.logger.error(error);
            return {
                isOk: false,
                ...ERRORS.FAILED_TO_GET_SYSTEM_STATS,
            };
        }
    }

    public async getUsersStats(reset: boolean): Promise<TResult<GetUsersStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getAllUsersStats(reset);

            if (!response.isOk || !response.data) {
                this.logger.warn(response);

                return fail(ERRORS.FAILED_TO_GET_USERS_STATS);
            }

            const combinedUsers = new Map<
                string,
                { username: string; uplink: number; downlink: number }
            >();
            for (const user of response.data.users) {
                combinedUsers.set(user.username, { ...user });
            }

            const mieruUsers = await this.mitaService.getUserStats(reset).catch((error) => {
                // Xray stats may already have been reset. Keep them flowing even if Mieru
                // is temporarily unavailable; Mita's baseline is only advanced on success,
                // so its accumulated traffic will be picked up by the next poll.
                this.logger.error(`Failed to collect Mieru user stats: ${String(error)}`);
                return [];
            });

            for (const user of mieruUsers) {
                const current = combinedUsers.get(user.username);
                if (current) {
                    current.uplink += user.uplink;
                    current.downlink += user.downlink;
                } else {
                    combinedUsers.set(user.username, { ...user });
                }
            }

            return ok(
                new GetUsersStatsResponseModel(
                    Array.from(combinedUsers.values()).filter(
                        (user) => user.uplink !== 0 || user.downlink !== 0,
                    ),
                ),
            );

            // const demoRes = Array.from({ length: 160_000 }, (_, i) => ({
            //     username: String(i + 1),
            //     uplink: Math.floor(Math.random() * (107374182400 - 10485760) + 10485760), // Random between 10MB and 100GB
            //     downlink: Math.floor(Math.random() * (107374182400 - 10485760) + 10485760), // Random between 10MB and 100GB
            // }));

            // return {
            //     isOk: true,
            //     response: new GetUsersStatsResponseModel(demoRes),
            // };
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_USERS_STATS);
        }
    }

    public async getInboundStats(
        tag: string,
        reset: boolean,
    ): Promise<TResult<GetInboundStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getInboundStats(tag, reset);

            if (!response.isOk || !response.data || !response.data.inbound) {
                return fail(ERRORS.FAILED_TO_GET_INBOUND_STATS);
            }

            return ok(
                new GetInboundStatsResponseModel({
                    inbound: response.data.inbound.inbound,
                    downlink: response.data.inbound.downlink,
                    uplink: response.data.inbound.uplink,
                }),
            );
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_INBOUND_STATS);
        }
    }

    public async getOutboundStats(
        tag: string,
        reset: boolean,
    ): Promise<TResult<GetOutboundStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getOutboundStats(tag, reset);

            if (!response.isOk || !response.data || !response.data.outbound) {
                return fail(ERRORS.FAILED_TO_GET_OUTBOUND_STATS);
            }

            return ok(
                new GetOutboundStatsResponseModel({
                    outbound: response.data.outbound.outbound,
                    downlink: response.data.outbound.downlink,
                    uplink: response.data.outbound.uplink,
                }),
            );
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_OUTBOUND_STATS);
        }
    }

    public async getAllInboundsStats(
        reset: boolean,
    ): Promise<TResult<GetAllInboundsStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getAllInboundsStats(reset);

            if (!response.isOk || !response.data) {
                return fail(ERRORS.FAILED_TO_GET_INBOUNDS_STATS);
            }

            return ok(new GetAllInboundsStatsResponseModel(response.data.inbounds));
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_INBOUNDS_STATS);
        }
    }

    public async getAllOutboundsStats(
        reset: boolean,
    ): Promise<TResult<GetAllOutboundsStatsResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getAllOutboundsStats(reset);

            if (!response.isOk || !response.data) {
                this.logger.error(response);
                return fail(ERRORS.FAILED_TO_GET_OUTBOUNDS_STATS);
            }

            return ok(new GetAllOutboundsStatsResponseModel(response.data.outbounds));
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_INBOUNDS_STATS);
        }
    }

    public async getCombinedStats(reset: boolean): Promise<TResult<GetCombinedStatsResponseModel>> {
        try {
            const { isOk: isOkInbounds, data: inboundsData } =
                await this.xtlsSdk.stats.getAllInboundsStats(reset);
            const { isOk: isOkOutbounds, data: outboundsData } =
                await this.xtlsSdk.stats.getAllOutboundsStats(reset);

            if (!isOkInbounds || !inboundsData || !isOkOutbounds || !outboundsData) {
                return fail(ERRORS.FAILED_TO_GET_COMBINED_STATS);
            }

            const mieru = await this.mitaService.getNodeStats(reset).catch((error) => {
                this.logger.error(`Failed to collect Mieru node stats: ${String(error)}`);
                return null;
            });
            const inbounds = [...inboundsData.inbounds];
            const outbounds = [...outboundsData.outbounds];
            if (mieru) {
                inbounds.push({
                    inbound: mieru.tag,
                    uplink: mieru.uplink,
                    downlink: mieru.downlink,
                });
                outbounds.push({
                    outbound: 'aexva-mieru-direct',
                    uplink: mieru.uplink,
                    downlink: mieru.downlink,
                });
            }
            return ok(new GetCombinedStatsResponseModel(inbounds, outbounds));
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.FAILED_TO_GET_COMBINED_STATS);
        }
    }

    public async getUserIpList(userId: string): Promise<TResult<GetUserIpListResponseModel>> {
        try {
            const userIps = await this.xtlsSdk.stats.rawClient.getStatsOnlineIpList({
                name: `user>>>${userId}>>>online`,
                reset: true,
            });

            const ips = Object.entries(userIps.ips).map(([ip, timestamp]) => ({
                ip,
                lastSeen: new Date(timestamp * 1000),
            }));

            return ok(new GetUserIpListResponseModel(ips));
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 5) {
                return ok(new GetUserIpListResponseModel([]));
            }

            this.logger.error(error);
            return ok(new GetUserIpListResponseModel([]));
        }
    }

    public async getUsersIpList(): Promise<TResult<GetUsersIpListResponseModel>> {
        try {
            const response = await this.xtlsSdk.stats.getUsersStats(false, false);

            if (!response.isOk || !response.data || !response.data.users) {
                this.logger.error(response);
                return ok(new GetUsersIpListResponseModel([]));
            }

            return ok(new GetUsersIpListResponseModel(response.data.users));
        } catch (error) {
            this.logger.error(error);
            return ok(new GetUsersIpListResponseModel([]));
        }
    }
}
