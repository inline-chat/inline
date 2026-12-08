netlab: 500 seeds from 1, 12 variants, 7 families


### calm

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 1 | 0 | 99.9% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 716 | 0 |
| legacy+wait | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 1 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 716 | 0 |
| legacy+durable | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 716 | 0 |
| link-only | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 2 | 0 | 99.8% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next-idle30 | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 2 | 0 |
| next-t8 | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next-adaptive | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next-nomile | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next+drain | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next+keys | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |
| next+server | 500/500 | 100.0% | 0.1/0.2 | 100.0% | 0 | 0 | 100.0% | 0.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 8.4 | 39 | 0 |

_calm: 7258671 events, 1993 simulated hours in 0.8 s wall_

### mobile

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.3/52.5 | 98.7% | 66 | 0 | 87.9% | 7.2 | 0.12/53.0 | 0 | 0 | 1987 | 0.0/0.0 | 53.6 | 624 | 0 |
| legacy+wait | 500/500 | 100.0% | 0.3/54.8 | 98.5% | 75 | 0 | 97.0% | 24.1 | 0.12/53.9 | 0 | 0 | 1977 | 0.0/0.0 | 53.7 | 624 | 0 |
| legacy+durable | 500/500 | 100.0% | 0.3/54.4 | 100.0% | 0 | 0 | 97.1% | 24.2 | 0.12/54.1 | 0 | 0 | 2001 | 0.0/0.0 | 53.8 | 624 | 0 |
| link-only | 500/500 | 100.0% | 0.3/46.3 | 98.7% | 68 | 0 | 90.6% | 7.7 | 0.12/50.6 | 0 | 0 | 43 | 0.0/0.0 | 42.2 | 31 | 0 |
| next | 500/500 | 100.0% | 0.3/45.3 | 100.0% | 0 | 0 | 97.9% | 20.6 | 0.12/49.9 | 0 | 0 | 41 | 0.0/0.0 | 42.2 | 31 | 0 |
| next-idle30 | 500/500 | 100.0% | 0.3/47.7 | 100.0% | 0 | 0 | 97.8% | 20.7 | 0.12/50.6 | 0 | 0 | 50 | 0.0/0.0 | 42.3 | 2 | 0 |
| next-t8 | 500/500 | 100.0% | 0.3/47.0 | 100.0% | 0 | 0 | 97.7% | 22.2 | 0.12/50.1 | 0 | 0 | 137 | 0.0/0.0 | 42.8 | 31 | 0 |
| next-adaptive | 500/500 | 100.0% | 0.3/51.9 | 100.0% | 0 | 0 | 96.9% | 23.7 | 0.12/51.2 | 0 | 0 | 747 | 0.0/0.0 | 46.4 | 31 | 0 |
| next-nomile | 500/500 | 100.0% | 0.3/50.2 | 100.0% | 0 | 0 | 97.6% | 21.6 | 0.12/53.5 | 0 | 0 | 934 | 0.0/0.0 | 47.5 | 32 | 0 |
| next+drain | 500/500 | 100.0% | 0.3/45.3 | 100.0% | 0 | 0 | 97.9% | 20.6 | 0.12/49.9 | 0 | 0 | 41 | 0.0/0.0 | 42.2 | 31 | 0 |
| next+keys | 500/500 | 100.0% | 0.3/45.3 | 100.0% | 0 | 0 | 97.9% | 20.6 | 0.12/49.9 | 0 | 0 | 41 | 0.0/0.0 | 42.2 | 31 | 0 |
| next+server | 500/500 | 100.0% | 0.3/45.3 | 100.0% | 0 | 0 | 97.9% | 20.6 | 0.12/49.9 | 0 | 0 | 41 | 0.0/0.0 | 42.2 | 31 | 0 |
- legacy: teardowns {"connect_timeout": 1631, "network_lost": 2097, "ping_timeout": 366, "route_changed": 3061}
- legacy+wait: teardowns {"connect_timeout": 1618, "network_lost": 2100, "ping_timeout": 373, "route_changed": 3068}
- legacy+durable: teardowns {"connect_timeout": 1629, "network_lost": 2100, "ping_timeout": 387, "route_changed": 3065}
- link-only: teardowns {"connect_timeout": 38, "network_lost": 2107, "route_changed": 3072, "unresponsive": 5}
- next: teardowns {"connect_timeout": 36, "network_lost": 2117, "route_changed": 3072, "unresponsive": 5}
- next-idle30: teardowns {"connect_timeout": 45, "network_lost": 2107, "route_changed": 3073, "unresponsive": 6}
- next-t8: teardowns {"connect_timeout": 50, "network_lost": 2114, "route_changed": 3072, "unresponsive": 90}
- next-adaptive: teardowns {"connect_timeout": 93, "network_lost": 2097, "route_changed": 3066, "unresponsive": 668}
- next-nomile: teardowns {"connect_timeout": 935, "network_lost": 2111, "route_changed": 3069, "unresponsive": 5}
- next+drain: teardowns {"connect_timeout": 36, "network_lost": 2117, "route_changed": 3072, "unresponsive": 5}
- next+keys: teardowns {"connect_timeout": 36, "network_lost": 2117, "route_changed": 3072, "unresponsive": 5}
- next+server: teardowns {"connect_timeout": 36, "network_lost": 2117, "route_changed": 3072, "unresponsive": 5}

_mobile: 8773982 events, 1996 simulated hours in 1.0 s wall_

### zombie

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.3/54.6 | 92.1% | 392 | 0 | 84.5% | 0.5 | 0.12/56.9 | 0 | 0 | 0 | 9.7/10.4 | 55.6 | 626 | 0 |
| legacy+wait | 500/500 | 100.0% | 0.3/56.1 | 91.9% | 397 | 0 | 97.2% | 22.5 | 0.12/54.1 | 0 | 0 | 0 | 9.7/10.4 | 55.5 | 626 | 0 |
| legacy+durable | 500/500 | 100.0% | 0.3/56.1 | 100.0% | 0 | 0 | 97.2% | 22.2 | 0.12/54.6 | 0 | 0 | 0 | 9.7/10.4 | 55.6 | 626 | 0 |
| link-only | 500/500 | 100.0% | 0.3/53.2 | 83.4% | 831 | 0 | 77.2% | 0.5 | 0.13/56.5 | 0 | 0 | 0 | 15.8/26.1 | 46.7 | 42 | 0 |
| next | 500/500 | 100.0% | 0.3/57.9 | 100.0% | 0 | 0 | 97.0% | 24.8 | 0.13/54.5 | 0 | 0 | 0 | 15.8/26.0 | 46.7 | 42 | 0 |
| next-idle30 | 500/500 | 100.0% | 0.3/58.0 | 100.0% | 0 | 0 | 97.3% | 24.8 | 0.13/57.8 | 0 | 0 | 0 | 17.2/39.5 | 44.3 | 7 | 0 |
| next-t8 | 500/500 | 100.0% | 0.3/53.9 | 100.0% | 0 | 0 | 97.1% | 21.8 | 0.12/57.9 | 0 | 0 | 0 | 11.5/22.1 | 49.5 | 44 | 0 |
| next-adaptive | 500/500 | 100.0% | 0.3/59.7 | 100.0% | 0 | 0 | 97.6% | 23.0 | 0.12/57.3 | 0 | 0 | 0 | 10.0/18.0 | 52.8 | 45 | 0 |
| next-nomile | 500/500 | 100.0% | 0.3/57.6 | 100.0% | 0 | 0 | 96.9% | 24.8 | 0.13/54.3 | 0 | 0 | 0 | 15.8/26.0 | 46.7 | 42 | 0 |
| next+drain | 500/500 | 100.0% | 0.3/57.9 | 100.0% | 0 | 0 | 97.0% | 24.8 | 0.13/54.5 | 0 | 0 | 0 | 15.8/26.0 | 46.7 | 42 | 0 |
| next+keys | 500/500 | 100.0% | 0.3/57.9 | 100.0% | 0 | 0 | 97.0% | 24.8 | 0.13/54.5 | 0 | 0 | 0 | 15.8/26.0 | 46.7 | 42 | 0 |
| next+server | 500/500 | 100.0% | 0.3/57.9 | 100.0% | 0 | 0 | 97.0% | 24.8 | 0.13/54.5 | 0 | 0 | 0 | 15.8/26.0 | 46.7 | 42 | 0 |
- legacy: teardowns {"connect_timeout": 3168, "ping_timeout": 5594}
- legacy+wait: teardowns {"connect_timeout": 3159, "ping_timeout": 5593}
- legacy+durable: teardowns {"connect_timeout": 3166, "ping_timeout": 5594}
- link-only: teardowns {"connect_timeout": 2158, "unresponsive": 5121}
- next: teardowns {"connect_timeout": 2146, "unresponsive": 5130}
- next-idle30: teardowns {"connect_timeout": 1907, "unresponsive": 4968}
- next-t8: teardowns {"connect_timeout": 2452, "unresponsive": 5288}
- next-adaptive: teardowns {"connect_timeout": 2846, "unresponsive": 5440}
- next-nomile: teardowns {"connect_timeout": 2147, "unresponsive": 5130}
- next+drain: teardowns {"connect_timeout": 2146, "unresponsive": 5130}
- next+keys: teardowns {"connect_timeout": 2146, "unresponsive": 5130}
- next+server: teardowns {"connect_timeout": 2146, "unresponsive": 5130}

_zombie: 8615513 events, 1998 simulated hours in 1.0 s wall_

### deploy

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.1/34.7 | 98.9% | 57 | 0 | 89.0% | 11.6 | 0.04/27.9 | 0 | 0 | 2 | 0.0/0.0 | 99.6 | 650 | 2176 |
| legacy+wait | 500/500 | 100.0% | 0.1/34.7 | 98.7% | 64 | 0 | 98.4% | 26.1 | 0.04/28.4 | 0 | 0 | 3 | 0.0/0.0 | 99.5 | 649 | 2178 |
| legacy+durable | 500/500 | 100.0% | 0.1/34.7 | 98.7% | 64 | 0 | 98.4% | 26.1 | 0.04/28.4 | 0 | 0 | 3 | 0.0/0.0 | 99.5 | 649 | 2178 |
| link-only | 500/500 | 100.0% | 0.1/33.7 | 97.1% | 141 | 0 | 89.7% | 12.7 | 0.04/24.8 | 0 | 0 | 17 | 0.0/0.0 | 91.4 | 36 | 2229 |
| next | 500/500 | 100.0% | 0.1/33.9 | 97.2% | 137 | 0 | 98.2% | 25.8 | 0.04/24.7 | 0 | 0 | 15 | 0.0/0.0 | 91.6 | 36 | 2237 |
| next-idle30 | 500/500 | 100.0% | 0.1/34.8 | 96.9% | 155 | 0 | 98.2% | 25.6 | 0.04/23.9 | 0 | 0 | 21 | 0.0/0.0 | 88.0 | 2 | 2253 |
| next-t8 | 500/500 | 100.0% | 0.1/33.9 | 97.2% | 135 | 0 | 98.2% | 25.8 | 0.04/24.7 | 0 | 0 | 15 | 0.0/0.0 | 91.6 | 36 | 2238 |
| next-adaptive | 500/500 | 100.0% | 0.1/33.9 | 97.2% | 135 | 0 | 98.2% | 25.8 | 0.04/24.7 | 0 | 0 | 15 | 0.0/0.0 | 91.7 | 36 | 2238 |
| next-nomile | 500/500 | 100.0% | 0.1/33.9 | 97.2% | 137 | 0 | 98.2% | 25.8 | 0.04/24.7 | 0 | 0 | 15 | 0.0/0.0 | 91.6 | 36 | 2237 |
| next+drain | 500/500 | 100.0% | 0.1/35.3 | 98.4% | 80 | 0 | 98.2% | 25.8 | 0.04/32.1 | 0 | 0 | 11 | 0.0/0.0 | 107.0 | 36 | 2192 |
| next+keys | 500/500 | 100.0% | 0.1/25.3 | 100.0% | 0 | 0 | 99.4% | 22.2 | 0.04/15.0 | 0 | 0 | 28 | 0.0/0.0 | 78.6 | 37 | 0 |
| next+server | 500/500 | 100.0% | 0.1/25.4 | 100.0% | 0 | 0 | 99.3% | 22.8 | 0.04/22.3 | 0 | 0 | 22 | 0.0/0.0 | 96.8 | 37 | 0 |
- legacy: teardowns {"connect_timeout": 1, "ping_timeout": 1}
- legacy+wait: teardowns {"connect_timeout": 1, "ping_timeout": 2}
- legacy+durable: teardowns {"connect_timeout": 1, "ping_timeout": 2}
- link-only: teardowns {"connect_timeout": 6, "unresponsive": 11}
- next: teardowns {"connect_timeout": 4, "unresponsive": 11}
- next-idle30: teardowns {"connect_timeout": 5, "unresponsive": 16}
- next-t8: teardowns {"connect_timeout": 4, "unresponsive": 11}
- next-adaptive: teardowns {"connect_timeout": 4, "unresponsive": 11}
- next-nomile: teardowns {"connect_timeout": 4, "unresponsive": 11}
- next+drain: teardowns {"connect_timeout": 6, "unresponsive": 5}
- next+keys: teardowns {"connect_timeout": 1, "unresponsive": 27}
- next+server: teardowns {"connect_timeout": 1, "unresponsive": 21}

_deploy: 8693940 events, 1995 simulated hours in 1.0 s wall_

### stall

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.1/33.0 | 100.0% | 0 | 0 | 98.6% | 20.3 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 719 | 0 |
| legacy+wait | 500/500 | 100.0% | 0.1/33.0 | 100.0% | 0 | 0 | 98.6% | 20.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 719 | 0 |
| legacy+durable | 500/500 | 100.0% | 0.1/33.0 | 100.0% | 0 | 0 | 98.6% | 20.2 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 719 | 0 |
| link-only | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next-idle30 | 500/500 | 100.0% | 0.1/34.3 | 100.0% | 0 | 0 | 98.8% | 19.8 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 2 | 0 |
| next-t8 | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next-adaptive | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next-nomile | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next+drain | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next+keys | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |
| next+server | 500/500 | 100.0% | 0.1/35.1 | 100.0% | 0 | 0 | 98.9% | 20.0 | 0.03/0.1 | 0 | 0 | 0 | 0.0/0.0 | 3.0 | 39 | 0 |

_stall: 7072352 events, 1993 simulated hours in 0.9 s wall_

### lifecycle

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.3% | 0.5 | 4.74/900.2 | 0 | 0 | 1 | 0.0/0.0 | 13.0 | 347 | 0 |
| legacy+wait | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.59/899.5 | 0 | 0 | 1 | 0.0/0.0 | 13.0 | 347 | 0 |
| legacy+durable | 500/500 | 100.0% | 0.3/0.6 | 100.0% | 1 | 0 | 99.9% | 0.6 | 4.55/899.5 | 0 | 0 | 1 | 0.0/0.0 | 13.0 | 347 | 0 |
| link-only | 500/500 | 100.0% | 0.3/0.6 | 99.6% | 11 | 0 | 99.3% | 0.5 | 4.90/904.0 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next-idle30 | 500/500 | 100.0% | 0.3/0.6 | 100.0% | 0 | 0 | 100.0% | 0.6 | 6.17/903.6 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 2 | 0 |
| next-t8 | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next-adaptive | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next-nomile | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next+drain | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next+keys | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
| next+server | 500/500 | 100.0% | 0.3/0.6 | 99.8% | 5 | 0 | 99.9% | 0.6 | 4.95/905.5 | 0 | 0 | 0 | 0.0/0.0 | 13.0 | 19 | 0 |
- legacy: teardowns {"not_wanted": 1205, "ping_timeout": 7, "unresponsive": 158}
- legacy+wait: teardowns {"not_wanted": 1205, "ping_timeout": 7, "unresponsive": 158}
- legacy+durable: teardowns {"not_wanted": 1205, "ping_timeout": 7, "unresponsive": 158}
- link-only: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next-idle30: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next-t8: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next-adaptive: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next-nomile: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next+drain: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next+keys: teardowns {"not_wanted": 1202, "unresponsive": 164}
- next+server: teardowns {"not_wanted": 1202, "unresponsive": 164}

_lifecycle: 5764700 events, 2000 simulated hours in 0.6 s wall_

### mixed

| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 500/500 | 100.0% | 0.3/77.2 | 95.1% | 192 | 0 | 81.3% | 9.5 | 0.16/632.4 | 0 | 0 | 1019 | 9.8/10.3 | 82.8 | 463 | 1100 |
| legacy+wait | 500/500 | 100.0% | 0.3/80.2 | 95.3% | 182 | 0 | 95.4% | 26.1 | 0.16/629.2 | 0 | 0 | 1064 | 9.8/10.4 | 83.1 | 463 | 1104 |
| legacy+durable | 500/500 | 100.0% | 0.3/76.7 | 99.3% | 27 | 0 | 95.3% | 26.2 | 0.16/630.3 | 0 | 0 | 1052 | 9.8/10.4 | 83.0 | 463 | 1104 |
| link-only | 500/500 | 100.0% | 0.3/70.7 | 90.9% | 345 | 0 | 79.6% | 10.1 | 0.16/626.3 | 0 | 0 | 33 | 13.6/25.9 | 67.9 | 27 | 1119 |
| next | 500/500 | 100.0% | 0.3/69.6 | 98.1% | 72 | 0 | 95.5% | 26.1 | 0.16/622.9 | 0 | 0 | 34 | 13.7/25.7 | 68.2 | 27 | 1116 |
| next-idle30 | 500/500 | 100.0% | 0.3/76.6 | 98.3% | 65 | 0 | 95.5% | 25.8 | 0.16/631.4 | 0 | 0 | 38 | 14.2/38.1 | 66.0 | 3 | 1117 |
| next-t8 | 500/500 | 100.0% | 0.3/67.6 | 98.7% | 51 | 0 | 95.5% | 26.0 | 0.16/626.0 | 0 | 0 | 78 | 10.0/21.8 | 70.1 | 28 | 1116 |
| next-adaptive | 500/500 | 100.0% | 0.3/71.0 | 98.4% | 62 | 0 | 94.9% | 26.6 | 0.16/627.9 | 0 | 0 | 392 | 10.0/18.4 | 73.0 | 27 | 1120 |
| next-nomile | 500/500 | 100.0% | 0.3/73.1 | 98.1% | 72 | 0 | 95.2% | 25.9 | 0.16/624.3 | 0 | 0 | 524 | 13.5/25.7 | 71.2 | 27 | 1115 |
| next+drain | 500/500 | 100.0% | 0.3/69.1 | 98.6% | 54 | 0 | 95.4% | 26.5 | 0.17/622.5 | 0 | 0 | 32 | 13.6/25.7 | 73.8 | 27 | 1111 |
| next+keys | 500/500 | 100.0% | 0.3/70.0 | 100.0% | 1 | 0 | 96.2% | 25.5 | 0.16/620.4 | 0 | 0 | 34 | 13.7/25.7 | 62.1 | 27 | 0 |
| next+server | 500/500 | 100.0% | 0.3/68.6 | 100.0% | 1 | 0 | 96.1% | 25.8 | 0.16/623.0 | 0 | 0 | 37 | 13.7/25.7 | 68.0 | 27 | 0 |
- legacy: teardowns {"connect_timeout": 2166, "network_lost": 857, "not_wanted": 937, "ping_timeout": 1881, "route_changed": 1150}
- legacy+wait: teardowns {"connect_timeout": 2198, "network_lost": 848, "not_wanted": 936, "ping_timeout": 1903, "route_changed": 1148}
- legacy+durable: teardowns {"connect_timeout": 2186, "network_lost": 845, "not_wanted": 935, "ping_timeout": 1898, "route_changed": 1148}
- link-only: teardowns {"connect_timeout": 943, "network_lost": 855, "not_wanted": 963, "route_changed": 1166, "unresponsive": 1583}
- next: teardowns {"connect_timeout": 936, "network_lost": 858, "not_wanted": 959, "route_changed": 1169, "unresponsive": 1578}
- next-idle30: teardowns {"connect_timeout": 865, "network_lost": 854, "not_wanted": 956, "route_changed": 1180, "unresponsive": 1528}
- next-t8: teardowns {"connect_timeout": 1060, "network_lost": 857, "not_wanted": 954, "route_changed": 1165, "unresponsive": 1680}
- next-adaptive: teardowns {"connect_timeout": 1215, "network_lost": 857, "not_wanted": 951, "route_changed": 1166, "unresponsive": 2020}
- next-nomile: teardowns {"connect_timeout": 1460, "network_lost": 860, "not_wanted": 959, "route_changed": 1168, "unresponsive": 1563}
- next+drain: teardowns {"connect_timeout": 962, "network_lost": 846, "not_wanted": 945, "route_changed": 1166, "unresponsive": 1563}
- next+keys: teardowns {"connect_timeout": 916, "network_lost": 861, "not_wanted": 969, "route_changed": 1189, "unresponsive": 1601}
- next+server: teardowns {"connect_timeout": 928, "network_lost": 853, "not_wanted": 967, "route_changed": 1178, "unresponsive": 1593}

_mixed: 8311236 events, 1999 simulated hours in 0.9 s wall_
